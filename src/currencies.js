/**
 * 32 tracked currencies aligned with exchangerates/lib/currency_data.dart.
 * All rates in storage use PLN as reference (`mid` = PLN per 1 unit of CODE).
 */
export const TRACKED_CURRENCIES = [
  'THB', 'USD', 'AUD', 'HKD', 'CAD', 'NZD', 'SGD', 'EUR',
  'HUF', 'CHF', 'GBP', 'UAH', 'JPY', 'CZK', 'DKK', 'ISK',
  'NOK', 'SEK', 'RON', 'TRY', 'ILS', 'CLP', 'PHP', 'MXN',
  'PLN', 'ZAR', 'BRL', 'MYR', 'IDR', 'INR', 'KRW', 'CNY',
];

export const TRACKED_SET = new Set(TRACKED_CURRENCIES);
