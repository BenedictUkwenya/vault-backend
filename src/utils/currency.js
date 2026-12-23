/**
 * Prices are entered in the business's local currency. Mirrors
 * vault-mobile/src/lib/currency.ts so totals group the same way the app shows them.
 */
const CURRENCY_BY_COUNTRY = {
  nigeria: 'NGN',
  ng: 'NGN',
  'united kingdom': 'GBP',
  uk: 'GBP',
  gb: 'GBP',
  canada: 'CAD',
  ca: 'CAD',
};

function currencyForCountry(country) {
  if (!country) return 'USD';
  return CURRENCY_BY_COUNTRY[String(country).trim().toLowerCase()] || 'USD';
}

module.exports = { currencyForCountry };
