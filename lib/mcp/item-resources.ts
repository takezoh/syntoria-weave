export const ITEM_APP_URI = 'ui://action-tools/items';
export const ITEM_STATE_URI = 'item-state://current';
export const ITEM_APP_MIME = 'text/html;profile=mcp-app';

export const itemStateResource = {
  uri: ITEM_STATE_URI, name: 'current-item-state', title: 'Current Items', mimeType: 'application/json',
  description: 'Read the first Item page and its change cursor. Use list_items to continue the snapshot. Notifications are refresh hints.',
};

export const itemAppResource = { uri: ITEM_APP_URI, name: 'items', title: 'Items', mimeType: ITEM_APP_MIME };

export function acceptedItemResources(notifications: Record<string, unknown>): readonly string[] {
  const requested = notifications.resourceSubscriptions;
  return Array.isArray(requested) && requested.includes(ITEM_STATE_URI) ? [ITEM_STATE_URI] : [];
}
