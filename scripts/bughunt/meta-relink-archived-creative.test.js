// Regression: after an ad was relinked to another Meta ad, the link response (lean, no photo bytes)
// got the OLD ad's archived creative copied back from the opened row in memory, so the tile showed
// Meta ad A's photo as Meta ad B's. The stored copy belongs to the URL it was archived from.
// The server half is server/test_bug_hunt_meta_relink_name_probe.py.
// Run: node scripts/bughunt/meta-relink-archived-creative.test.js
const loadBrowserSource = require('../helpers/load-browser-source.js');

let failed = 0;
function check(name, ok, detail) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || !detail ? '' : `\n     ${detail}`}`);
  if (!ok) failed += 1;
}

const { run } = loadBrowserSource();
const J = JSON.stringify;
const OLD_PHOTO = 'data:image/png;base64,T0xEX0FEX1BIT1RP';
const OLD_URL = 'https://scontent.xx.fbcdn.net/v/t39/ad_a_creative_1111.jpg';
const merge = (incoming, known) => run(`JSON.stringify(mergeMutationInlineMedia('ads', ${J(incoming)}, ${J(known)}))`);
const opened = { id: 'ad_1', metaAdId: '900000000000001', metaThumbnailData: OLD_PHOTO, metaThumbnailArchivedFrom: OLD_URL, adPhotos: [] };

// 1. Relink: the server dropped the archive; the old bytes must not come back.
const relinked = JSON.parse(merge({ id: 'ad_1', metaAdId: '900000000000002', metaThumbnailUrl: '', _mediaOmitted: true, _photoCount: 0 }, opened));
check('a relinked ad does not get the old ad\'s archived photo back', !relinked.metaThumbnailData, `got ${J(relinked.metaThumbnailData)}`);
check('the ad\'s own uploads are still reattached', Array.isArray(relinked.adPhotos));
const tile = run(`metaAdThumbnailSrc(${J(relinked)})`);
check('the tile does not show the old ad\'s photo', tile !== OLD_PHOTO, `got ${J(tile)}`);

// 2. Same Meta ad, same archive: the opened row keeps its photo (no re-download).
const same = JSON.parse(merge({ id: 'ad_1', metaAdId: '900000000000001', metaThumbnailArchivedFrom: OLD_URL, _mediaOmitted: true, _photoCount: 0 }, opened));
check('a sync of the same archive keeps the stored photo', same.metaThumbnailData === OLD_PHOTO, `got ${J(same.metaThumbnailData)}`);

process.exit(failed ? 1 : 0);
