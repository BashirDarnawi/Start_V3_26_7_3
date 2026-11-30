// Regression: sanitizeInput(allowDataUrl) must hand a genuine photo data URL back byte for byte.
// The "on…=" strip ran over the whole data URL, so a PNG/GIF/WebP whose last base64 run started
// with on/On/oN/ON after a "+" or "/" lost that run (the IEND chunk and the end of IDAT) and was
// still accepted as a safe image. Run: node scripts/bughunt/sanitize-data-url.test.js
const zlib = require('zlib');
const loadBrowserSource = require('../helpers/load-browser-source.js');

let failed = 0;
function check(name, ok, detail) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || !detail ? '' : `\n     ${detail}`}`);
  if (!ok) failed += 1;
}

// A real 3x3 RGBA PNG (built with zlib + CRC32). Its base64 ends "…/onDnqJO8…ASUVORK5CYII=": the
// final alphanumeric run starts with "on" right after a "/", and the "=" padding follows it.
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAMAAAADCAYAAABWKLW/AAAAMklEQVR4nAEnANj/APC65t5MBOGS1HU6pgDIqyCTff/onDnqJO8Aplz7RFcP5Rw7vgN9p28T2INR3AQAAAAASUVORK5CYII=';
const pngEndsWithIend = (dataUrl) => {
  const bytes = Buffer.from(String(dataUrl).split(',')[1] || '', 'base64');
  return bytes.length >= 12 && bytes.subarray(bytes.length - 8, bytes.length - 4).toString('latin1') === 'IEND';
};
const pngInflates = (dataUrl) => {
  try {
    const bytes = Buffer.from(String(dataUrl).split(',')[1] || '', 'base64');
    const idatAt = bytes.indexOf(Buffer.from('IDAT'));
    const len = bytes.readUInt32BE(idatAt - 4);
    zlib.inflateSync(bytes.subarray(idatAt + 4, idatAt + 4 + len));
    return true;
  } catch (_) { return false; }
};
// Sanity: the fixture really is a complete, decodable PNG with the triggering tail.
check('fixture is a complete PNG (IEND, IDAT inflates)', pngEndsWithIend(PNG) && pngInflates(PNG));
check('fixture tail has a "/on" run before the padding', /[+/]on[A-Za-z0-9]*=+$/i.test(PNG));

const { run } = loadBrowserSource();
const J = JSON.stringify;
const describe = (got) => `got ${String(got).length} chars ending ${J(String(got).slice(-24))}, want ${PNG.length} ending ${J(PNG.slice(-24))}`;

// 1. sanitizeInput itself.
const direct = run(`Security.sanitizeInput(${J(PNG)}, { allowDataUrl: true })`);
check('sanitizeInput(allowDataUrl) keeps the photo byte for byte', direct === PNG, describe(direct));
const padded = run(`Security.sanitizeInput(${J('  ' + PNG + '\n')}, { allowDataUrl: true })`);
check('surrounding whitespace is trimmed, the photo is kept', padded === PNG, describe(padded));
const capped = run(`Security.sanitizeInput(${J(PNG)}, { allowDataUrl: true, maxLength: 30 })`);
check('maxLength still applies to a photo', capped === PNG.slice(0, 30), `got ${J(capped)}`);

// 2. Every photo field a record carries (string and array forms), through sanitizeObject/sanitizeRecord.
const rec = JSON.parse(run(`JSON.stringify(Security.sanitizeRecord('receipts', {
  photos: [${J(PNG)}], receiptImage: ${J(PNG)}, adPhotos: [${J(PNG)}], creativeImages: [${J(PNG)}],
  receiptPhoto: ${J(PNG)}, photo: ${J(PNG)}, nested: { list: [${J(PNG)}] }
}))`));
for (const key of ['receiptImage', 'receiptPhoto', 'photo']) {
  check(`sanitizeRecord keeps ${key}`, rec[key] === PNG, describe(rec[key]));
}
for (const key of ['photos', 'adPhotos', 'creativeImages']) {
  check(`sanitizeRecord keeps ${key}[0]`, rec[key] && rec[key][0] === PNG, describe(rec[key] && rec[key][0]));
}
check('sanitizeObject keeps a photo in a nested array', rec.nested && rec.nested.list[0] === PNG, describe(rec.nested && rec.nested.list[0]));
const req = JSON.parse(run(`JSON.stringify(Security.sanitizeRecord('adCampaignRequests', { name: 'Offer', creativeImages: [${J(PNG)}] }))`));
check('an Ads Studio request keeps its creative', req.creativeImages && req.creativeImages[0] === PNG, describe(req.creativeImages && req.creativeImages[0]));

// 3. The server-mode ad upload payload.
const ad = JSON.parse(run(`JSON.stringify(buildServerAdMutationData({ customerId: 'c1', adPhotos: [${J(PNG)}] }, { create: true }))`));
check('buildServerAdMutationData uploads the photo intact', ad.adPhotos && ad.adPhotos[0] === PNG, describe(ad.adPhotos && ad.adPhotos[0]));
check('the uploaded photo still decodes (IEND present)', ad.adPhotos && pngEndsWithIend(ad.adPhotos[0]) && pngInflates(ad.adPhotos[0]));

// 4. The guards that must not loosen: anything that is not a strict base64 image data URL still goes
// through the strip loop and the image check.
const attacks = [
  ['data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==', ''],
  ['data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+', ''],
  ['data:image/png;base64,AAAA" onerror="alert(1)', ''],
  ['data:image/png;base64,AAAA onerror=alert(1)', ''],
  ['data:image/png;base64,AA<script>alert(1)</script>AA', null],
  ['javascript:alert(1)//data:image/png;base64,AAAA', null],
  ['x onclick=alert(1) data:image/png;base64,AAAA', null]
];
for (const [input, want] of attacks) {
  const out = String(run(`Security.sanitizeInput(${J(input)}, { allowDataUrl: true })`));
  const safe = !/[<>"]|javascript:|vbscript:|\bon\w+\s*=/i.test(out) && !/data:(?!image\/(png|jpe?g|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$)/i.test(out);
  check(`still neutralised: ${J(input)}`, (want === null || out === want) && safe, `got ${J(out)}`);
}
// Without allowDataUrl a photo string is not trusted (ordinary text fields).
const plain = String(run(`Security.sanitizeInput(${J(PNG)})`));
check('without allowDataUrl the data: scheme is still stripped', !/data:/i.test(plain), `got ${J(plain.slice(0, 40))}`);
check('ordinary text keeps its old stripping', run(`Security.sanitizeInput('Paid on 5 = ok, online=yes')`) === 'Paid on 5 = ok, yes');

if (failed) {
  console.log(`\n${failed} check(s) failed`);
  process.exit(1);
}
console.log('\nall checks passed');
