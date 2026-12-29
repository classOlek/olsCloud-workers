/**
 * Takes the place of EE2's `web/Config.ts`, which needs a window. The settings of the price check are
 * EE2's defaults, from `initInstance` in `PriceCheckWindow.vue`.
 */
export const PRICE_CHECK_SETTINGS = {
  wmType: 'price-check',
  collapseListings: 'api',
  activateStockFilter: false,
  searchStatRange: 10,
  defaultAllSelected: false,
  defaultCurrency: null,
  listingType: 'securable',
  coreCurrency: 'exalted',
  apiLatencySeconds: 2,
  savedAugments: {},
} as const;

const CONFIG = {
  language: 'en',
  realm: 'pc-ggg',
  preferredTradeSite: 'default',
  widgets: [PRICE_CHECK_SETTINGS],
};

export const AppConfig = (type?: string): unknown =>
  type === undefined ? CONFIG : CONFIG.widgets.find((widget) => widget.wmType === type);

export const poeWebApi = (): string => 'www.pathofexile.com';
