// Pinned Unicode CLDR 49.1.0 (territoryInfo minus ZZ, likelySubtags for und-REGION).
// Keep the existing English defaults for IN/PH. Use French for Clipperton (CP).
// Includes the 249 ISO regions plus AC, CP, CQ, DG, EA, IC, TA and XK.
// Make the same decision offline in Electron and Chromium on every host OS.
const regionLanguages: Readonly<Record<string, string>> = {
  AC: 'en', AD: 'ca', AE: 'ar', AF: 'fa', AG: 'en', AI: 'en', AL: 'sq', AM: 'hy',
  AO: 'pt', AQ: 'en', AR: 'es', AS: 'sm', AT: 'de', AU: 'en', AW: 'nl', AX: 'sv',
  AZ: 'az', BA: 'bs', BB: 'en', BD: 'bn', BE: 'nl', BF: 'fr', BG: 'bg', BH: 'ar',
  BI: 'rn', BJ: 'fr', BL: 'fr', BM: 'en', BN: 'ms', BO: 'es', BQ: 'pap', BR: 'pt',
  BS: 'en', BT: 'dz', BV: 'no', BW: 'en', BY: 'ru', BZ: 'en', CA: 'en', CC: 'ms',
  CD: 'fr', CF: 'sg', CG: 'fr', CH: 'de', CI: 'fr', CK: 'en', CL: 'es', CM: 'fr',
  CN: 'zh', CO: 'es', CP: 'fr', CQ: 'en', CR: 'es', CU: 'es', CV: 'pt', CW: 'pap',
  CX: 'en', CY: 'el', CZ: 'cs', DE: 'de', DG: 'en', DJ: 'fr', DK: 'da', DM: 'en',
  DO: 'es', DZ: 'ar', EA: 'es', EC: 'es', EE: 'et', EG: 'ar', EH: 'ar', ER: 'ti',
  ES: 'es', ET: 'am', FI: 'fi', FJ: 'en', FK: 'en', FM: 'en', FO: 'fo', FR: 'fr',
  GA: 'fr', GB: 'en', GD: 'en', GE: 'ka', GF: 'fr', GG: 'en', GH: 'ak', GI: 'en',
  GL: 'kl', GM: 'en', GN: 'fr', GP: 'fr', GQ: 'es', GR: 'el', GS: 'en', GT: 'es',
  GU: 'en', GW: 'pt', GY: 'en', HK: 'zh', HM: 'en', HN: 'es', HR: 'hr', HT: 'ht',
  HU: 'hu', IC: 'es', ID: 'id', IE: 'en', IL: 'he', IM: 'en', IN: 'en', IO: 'en',
  IQ: 'ar', IR: 'fa', IS: 'is', IT: 'it', JE: 'en', JM: 'en', JO: 'ar', JP: 'ja',
  KE: 'sw', KG: 'ky', KH: 'km', KI: 'en', KM: 'ar', KN: 'en', KP: 'ko', KR: 'ko',
  KW: 'ar', KY: 'en', KZ: 'ru', LA: 'lo', LB: 'ar', LC: 'en', LI: 'de', LK: 'si',
  LR: 'en', LS: 'st', LT: 'lt', LU: 'fr', LV: 'lv', LY: 'ar', MA: 'ar', MC: 'fr',
  MD: 'ro', ME: 'sr', MF: 'fr', MG: 'mg', MH: 'en', MK: 'mk', ML: 'bm', MM: 'my',
  MN: 'mn', MO: 'zh', MP: 'en', MQ: 'fr', MR: 'ar', MS: 'en', MT: 'mt', MU: 'fr',
  MV: 'dv', MW: 'en', MX: 'es', MY: 'ms', MZ: 'pt', NA: 'af', NC: 'fr', NE: 'ha',
  NF: 'en', NG: 'en', NI: 'es', NL: 'nl', NO: 'nb', NP: 'ne', NR: 'en', NU: 'en',
  NZ: 'en', OM: 'ar', PA: 'es', PE: 'es', PF: 'fr', PG: 'tpi', PH: 'en', PK: 'ur',
  PL: 'pl', PM: 'fr', PN: 'en', PR: 'es', PS: 'ar', PT: 'pt', PW: 'pau', PY: 'gn',
  QA: 'ar', RE: 'fr', RO: 'ro', RS: 'sr', RU: 'ru', RW: 'rw', SA: 'ar', SB: 'en',
  SC: 'fr', SD: 'ar', SE: 'sv', SG: 'en', SH: 'en', SI: 'sl', SJ: 'nb', SK: 'sk',
  SL: 'en', SM: 'it', SN: 'wo', SO: 'so', SR: 'nl', SS: 'ar', ST: 'pt', SV: 'es',
  SX: 'en', SY: 'ar', SZ: 'en', TA: 'en', TC: 'en', TD: 'ar', TF: 'fr', TG: 'fr',
  TH: 'th', TJ: 'tg', TK: 'tkl', TL: 'pt', TM: 'tk', TN: 'ar', TO: 'to', TR: 'tr',
  TT: 'en', TV: 'tvl', TW: 'zh', TZ: 'sw', UA: 'uk', UG: 'sw', UM: 'en', US: 'en',
  UY: 'es', UZ: 'uz', VA: 'it', VC: 'en', VE: 'es', VG: 'en', VI: 'en', VN: 'vi',
  VU: 'bi', WF: 'fr', WS: 'sm', XK: 'sq', YE: 'ar', YT: 'fr', ZA: 'en', ZM: 'en',
  ZW: 'sn'
}

export function languageForRegion(countryCode: string | undefined): string | undefined {
  if (typeof countryCode !== 'string' || !/^[a-zA-Z]{2}$/.test(countryCode.trim())) return undefined
  const code = countryCode.trim().toUpperCase()
  const region = code === 'UK' ? 'GB' : code === 'EL' ? 'GR' : code
  const language = regionLanguages[region]
  return language ? `${language}-${region}` : undefined
}
