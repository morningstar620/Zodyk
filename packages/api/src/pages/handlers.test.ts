import { DEFAULT_TENANT_ID } from '@zodyk/core';
import type { AuthSession } from '@zodyk/auth';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveRoute } from '../../../theme-engine/src/router';
import { archivePage, createPage, deletePage, publishPage, restorePageRevision, unarchivePage, updatePage } from './handlers';

type PageRow = {
  _id: string;
  title: string;
  slug: string;
  handle: string;
  status: string;
  parentId?: string;
  scheduledAt?: Date;
  tenantId: string;
};

type PageDocument = PageRow & {
  set(key: 'parentId' | 'scheduledAt' | 'publishedAt', value: unknown): void;
  save(): Promise<void>;
  toObject(): PageRow;
};

const fixture = vi.hoisted(() => {
  const pages = new Map<string, PageRow>();
  let sequence = 0xabcde;
  const storedBy = (filter: Partial<PageRow>) => [...pages.values()].filter((row) =>
    Object.entries(filter).every(([key, value]) =>
      key === '_id' ? row._id === String(value).toLowerCase() : row[key as keyof PageRow] === value,
    ),
  );
  function editable(row: PageRow) {
    const doc: PageDocument = {
      ...row,
      set(key: 'parentId' | 'scheduledAt' | 'publishedAt', value: unknown) {
        Object.assign(doc, { [key]: key === 'parentId' ? String(value) : value });
      },
      async save() { pages.set(doc._id, doc.toObject()); },
      toObject() { return { ...row, ...doc }; },
    };
    return doc;
  }
  const Page = {
    find(filter: Partial<PageRow>) {
      const query = { select: () => query, sort: () => query, lean: async () => storedBy(filter) };
      return query;
    },
    async findOne(filter: Partial<PageRow>) {
      const row = storedBy(filter)[0];
      return row ? editable(row) : null;
    },
    async findOneAndDelete(filter: Partial<PageRow>) {
      const row = storedBy(filter)[0];
      if (row) pages.delete(row._id);
      return row ?? null;
    },
    async create(fields: Omit<PageRow, '_id'>) {
      const _id = (++sequence).toString(16).padStart(24, '0');
      const row = { ...fields, _id };
      pages.set(_id, row);
      return editable(row);
    },
    async updateOne(filter: Partial<PageRow>, update: { $unset: Partial<Record<keyof PageRow, 1>> }) {
      for (const row of storedBy(filter)) {
        for (const key of Object.keys(update.$unset)) {
          Reflect.deleteProperty(row, key);
        }
      }
    },
  };
  return { pages, Page, readRevision: vi.fn(), invalidate: vi.fn() };
});

vi.mock('@zodyk/database', () => ({
  connectDatabase: async () => undefined,
  getModels: () => ({ Page: fixture.Page }),
  promoteDueScheduledContent: async () => ({ pages: 0, entries: 0 }),
  recordContentRevision: async () => undefined,
  deleteContentRevisions: async () => undefined,
  findContentRevision: fixture.readRevision,
}));
vi.mock('@zodyk/auth', async () => ({
  ...await import('../../../auth/src/rbac/check'),
  ...await import('../../../auth/src/rbac/middleware'),
  logAuditEvent: async () => undefined,
}));
vi.mock('../website-cache', () => ({ invalidateWebsiteCache: fixture.invalidate }));

const session: AuthSession = {
  userId: '000000000000000000000099',
  name: 'Test editor',
  email: 'editor@example.test',
  tenantId: DEFAULT_TENANT_ID,
  roleIds: [],
  permissions: ['pages:create', 'pages:update', 'pages:delete'],
};
const earlier = '2030-01-02T00:00:00.000Z';
const later = '2030-01-03T00:00:00.000Z';

function page(slug: string, fields: Record<string, unknown> = {}) {
  return createPage(session, { title: slug, slug, ...fields });
}

async function publicId(path: string) {
  const result = await resolveRoute(path, {
    pages: [...fixture.pages.values()].filter((row) =>
      row.tenantId === DEFAULT_TENANT_ID && row.status === 'published',
    ),
    metaDefinitions: [],
    findMetaEntries: async () => ({ items: [], total: 0 }),
    findMetaEntryByHandle: async () => null,
  });
  return result.page?._id.toString();
}

beforeEach(() => {
  fixture.pages.clear();
  fixture.invalidate.mockClear();
  fixture.readRevision.mockReset();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2030-01-01T00:00:00.000Z'));
});
afterEach(() => { vi.useRealTimers(); });

describe('nested page lifecycle', () => {
  it.each([
    { action: 'delete', mutate: deletePage },
    { action: 'archive', mutate: archivePage },
    { action: 'unarchive', mutate: unarchivePage },
  ])('refuses to $action the parent without dropping either public route', async ({ mutate }) => {
    const parent = await page('parent', { status: 'published' });
    const child = await page('child', { status: 'published', parentId: parent.id });
    expect(await publicId('/parent')).toBe(parent.id);
    expect(await publicId('/parent/child')).toBe(child.id);
    fixture.invalidate.mockClear();

    const status = await mutate(session, parent.id.toUpperCase()).then(() => 200, (error) => error.status);
    expect({
      status,
      parent: await publicId('/parent') ?? null,
      child: await publicId('/parent/child') ?? null,
      childState: fixture.pages.get(child.id)?.status,
    }).toEqual({ status: 409, parent: parent.id, child: child.id, childState: 'published' });
    expect(fixture.invalidate).not.toHaveBeenCalled();
  });

  it('keeps draft children linked and allows archive/delete after dependants are handled', async () => {
    const parent = await page('parent', { status: 'published' });
    const child = await page('child', { parentId: parent.id });
    await expect(deletePage(session, parent.id)).rejects.toMatchObject({ status: 409 });
    await expect(archivePage(session, parent.id)).resolves.toMatchObject({ status: 'archived' });
    expect(fixture.pages.get(child.id)?.parentId).toBe(parent.id);
    await expect(unarchivePage(session, parent.id)).resolves.toMatchObject({ status: 'draft' });
    await deletePage(session, child.id);
    await expect(deletePage(session, parent.id)).resolves.toEqual({ success: true });
  });

  it('rejects publication under a draft and serves the same path after publishing in order', async () => {
    const parent = await page('parent');
    const child = await page('child', { parentId: parent.id });
    const status = await publishPage(session, child.id, {}).then(() => 200, (error) => error.status);
    expect({
      status,
      storedState: fixture.pages.get(child.id)?.status,
      child: await publicId('/parent/child') ?? null,
    }).toEqual({ status: 400, storedState: 'draft', child: null });
    await publishPage(session, parent.id, {});
    await publishPage(session, child.id, {});
    expect(await publicId('/parent/child')).toBe(child.id);
  });

  it('requires the complete publication chain and compatible dates for every write path', async () => {
    const parent = await page('parent', { status: 'scheduled', scheduledAt: later });
    const child = await page('child', { parentId: parent.id, status: 'scheduled', scheduledAt: later });
    const leaf = await page('leaf', { parentId: child.id });
    await expect(publishPage(session, leaf.id, { scheduledAt: earlier })).rejects.toMatchObject({ status: 400 });
    await expect(createPage(session, { title: 'Extra', slug: 'extra', parentId: child.id, status: 'published' }))
      .rejects.toMatchObject({ status: 400 });
    await expect(updatePage(session, leaf.id, { status: 'scheduled', scheduledAt: earlier }))
      .rejects.toMatchObject({ status: 400 });
    await expect(publishPage(session, leaf.id, { scheduledAt: later })).resolves.toMatchObject({ status: 'scheduled' });
    await expect(archivePage(session, parent.id)).rejects.toMatchObject({ status: 409 });
    await expect(updatePage(session, parent.id, { status: 'draft' })).rejects.toMatchObject({ status: 409 });
    await expect(updatePage(session, parent.id, { scheduledAt: '2030-01-04T00:00:00.000Z' }))
      .rejects.toMatchObject({ status: 409 });
  });

  it('rejects publication through an already-public parent with a draft ancestor', async () => {
    const root = await page('root');
    const parent = await page('parent', { parentId: root.id });
    const child = await page('child', { parentId: parent.id });
    // Import an inconsistent legacy state that the guarded handlers no longer create.
    const existing = fixture.pages.get(parent.id)!;
    existing.status = 'published';

    await expect(publishPage(session, child.id, {})).rejects.toMatchObject({ status: 400 });
    expect(fixture.pages.get(child.id)?.status).toBe('draft');
  });

  it('allows removal when another tenant holds the only child reference', async () => {
    const parent = await page('parent', { status: 'published' });
    const other = await page('other', { parentId: parent.id });
    fixture.pages.get(other.id)!.tenantId = 'other-fixture-tenant';

    await expect(deletePage(session, parent.id)).resolves.toEqual({ success: true });
    expect(fixture.pages.get(other.id)?.tenantId).toBe('other-fixture-tenant');
  });

  it('checks reparenting and revision restores before changing an existing public page', async () => {
    const parent = await page('parent', { status: 'published' });
    const child = await page('child', { status: 'published', parentId: parent.id });
    const other = await page('other');
    await expect(updatePage(session, child.id, { parentId: other.id })).rejects.toMatchObject({ status: 400 });
    fixture.readRevision.mockResolvedValue({
      revision: 1,
      snapshot: { title: 'child', slug: 'child', handle: 'child', parentId: other.id, status: 'published' },
    });
    await expect(restorePageRevision(session, child.id, 'old')).rejects.toMatchObject({ status: 400 });
    expect(await publicId('/parent/child')).toBe(child.id);
    expect(await publicId('/other/child')).toBeUndefined();
  });
});
