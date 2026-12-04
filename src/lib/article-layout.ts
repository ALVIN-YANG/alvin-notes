import { getCollection } from 'astro:content';
import { dirname, basename } from 'node:path';
import type { StarlightRouteData } from '@astrojs/starlight/route-data';

export function hasArticleLayout({ slug, entry, toc }: StarlightRouteData) {
  if (!slug || entry.data.template === 'splash' || slug.startsWith('tools/')) return false;
  // Custom document routes can supply their own title and section list.
  return Boolean(entry.body?.trim() && !entry.data.hidePageTitle) ||
    Boolean(toc?.items.some(item => item.slug !== '_top' || item.children.length > 0));
}

type SidebarGroup = Extract<StarlightRouteData['sidebar'][number], { type: 'group' }>;

// Some published chapter directories have their own index but no site-wide navigation group.
export async function indexedArticleGroup({ entry }: StarlightRouteData): Promise<SidebarGroup | undefined> {
  if (entry.data.sidebar.hidden) return;
  const directory = dirname(entry.filePath);
  const siblings = await getCollection('docs', doc =>
    Boolean(doc.filePath && dirname(doc.filePath) === directory && !doc.data.draft && !doc.data.sidebar.hidden)
  );
  const index = siblings.find(doc => /^index\.mdx?$/.test(basename(doc.filePath!)));
  if (!index || index.id === 'index' || siblings.length < 2) return;
  const ordered = siblings.sort((a, b) =>
    (a.data.sidebar.order ?? Infinity) - (b.data.sidebar.order ?? Infinity) || a.id.localeCompare(b.id)
  );
  return {
    type: 'group', label: index.data.sidebar.label || index.data.title, collapsed: false, badge: undefined,
    entries: ordered.map(doc => ({
      type: 'link', href: `/${doc.id}/`, label: doc.data.sidebar.label || doc.data.title,
      isCurrent: doc.id === entry.id, attrs: doc.data.sidebar.attrs, badge: undefined,
    })),
  };
}
