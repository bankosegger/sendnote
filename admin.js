// Renders the /admin/ stats page (route in server.js). The CSP allows no
// inline styles or scripts, so the charts are plain SVG styled by style.css,
// and public/stats.js adds their tooltips.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// Content-hashed so a deploy changes the URLs: caches in front of the app can
// otherwise keep serving the previous version of a file.
const assetUrl = (file) => {
  const hash = crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname, 'public', file)));
  return `/${file}?v=${hash.digest('hex').slice(0, 10)}`;
};
const STYLE_URL = assetUrl('style.css');
const SCRIPT_URL = assetUrl('stats.js');

const esc = (value) => String(value).replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
const num = (n) => n.toLocaleString('en-US');
const round = (n) => Math.round(n * 100) / 100;

function bytes(n) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${i ? Number(n.toFixed(n < 100 ? 1 : 0)) : n} ${units[i]}`;
}

const parseDay = (date) => new Date(`${date}T00:00:00Z`);
const longDay = (date) =>
  parseDay(date).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
const shortDay = (date) => parseDay(date).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

const MODES = [
  ['burn', 'read-once'],
  ['1h', '1-hour'],
  ['1d', '1-day'],
  ['7d', '7-day'],
];

const count = (day, field) => day.counts[field] || 0;
const total = (daily, field) => daily.reduce((sum, day) => sum + count(day, field), 0);
const breakdown = (parts) =>
  parts
    .filter(([n]) => n > 0)
    .map(([n, label]) => `${num(n)} ${label}`)
    .join(' · ');

const meter = (share) =>
  '<dd><svg class="meter" viewBox="0 0 100 4" preserveAspectRatio="none" aria-hidden="true">' +
  `<rect class="meter-track" width="100" height="4"/><rect class="meter-fill" width="${round(Math.min(Math.max(share, 0), 1) * 100)}" height="4"/>` +
  '</svg></dd>';
const detail = (text, className = 'tile-detail') => (text ? `<dd class="${className}">${esc(text)}</dd>` : '');
const tile = (label, value, ...details) =>
  `<div class="tile"><dt>${esc(label)}</dt><dd class="tile-value">${esc(value)}</dd>${details.join('')}</div>`;

const CHART_WIDTH = 560;
const CHART_HEIGHT = 140;

// Gridline values: the smallest 1/2/5·10ⁿ step that covers max in at most
// three intervals.
function axisTicks(max) {
  let step = 1;
  for (let i = 1; 3 * step < max; i++) step = [1, 2, 5][i % 3] * 10 ** Math.floor(i / 3);
  return Array.from({ length: Math.max(Math.ceil(max / step), 1) + 1 }, (_, i) => i * step);
}

function barPath(x, width, height) {
  const y = CHART_HEIGHT - height;
  const r = Math.min(4, width / 2, height);
  return (
    `M${round(x)} ${CHART_HEIGHT}V${round(y + r)}` +
    `A${round(r)} ${round(r)} 0 0 1 ${round(x + r)} ${round(y)}H${round(x + width - r)}` +
    `A${round(r)} ${round(r)} 0 0 1 ${round(x + width)} ${round(y + r)}V${CHART_HEIGHT}Z`
  );
}

function chart({ title, field, daily, ticks, tip }) {
  const top = ticks.at(-1);
  const values = daily.map((day) => count(day, field));
  const peak = Math.max(...values);
  const first = shortDay(daily[0].date);
  const last = shortDay(daily.at(-1).date);
  const summary =
    `${title}, ${first} to ${last}: ${num(total(daily, field))} in total` +
    (peak ? `, at most ${num(peak)} on ${shortDay(daily[values.indexOf(peak)].date)}` : '');

  const slot = CHART_WIDTH / daily.length;
  const width = Math.min(24, slot - 2);
  const grid = ticks
    .map((tick) => {
      const y = round(CHART_HEIGHT - (tick / top) * CHART_HEIGHT);
      return `<line class="chart-grid${tick ? '' : ' chart-base'}" x1="0" x2="${CHART_WIDTH}" y1="${y}" y2="${y}"/>`;
    })
    .join('');
  const days = daily
    .map((day, i) => {
      const bar = values[i]
        ? `<path class="chart-bar" d="${barPath(i * slot + (slot - width) / 2, width, (values[i] / top) * CHART_HEIGHT)}"/>`
        : '';
      return (
        `<g class="chart-day" data-tip="${esc(tip(day))}">` +
        `<rect class="chart-hit" x="${round(i * slot)}" width="${round(slot)}" height="${CHART_HEIGHT}" fill="transparent"/>` +
        `${bar}</g>`
      );
    })
    .join('');

  return `
      <figure class="chart">
        <figcaption class="chart-title">${esc(title)}</figcaption>
        <div class="chart-body">
          <div class="chart-y" aria-hidden="true">${ticks.toReversed().map((tick) => `<span>${num(tick)}</span>`).join('')}</div>
          <div class="chart-plot" tabindex="0" role="img" aria-label="${esc(summary)}">
            <svg viewBox="0 0 ${CHART_WIDTH} ${CHART_HEIGHT}" aria-hidden="true">${grid}${days}</svg>
            <div class="chart-tip" hidden></div>
          </div>
          <div class="chart-x" aria-hidden="true"><span>${esc(first)}</span><span>${esc(last)}</span></div>
        </div>
      </figure>`;
}

function renderAdminPage({ current, daily, days, ranges }) {
  const remainingImageBytes = Math.max(current.maxImageBytes - current.reservedImageBytes, 0);
  const redisCap = current.redisMemoryBytes !== null && current.redisMaxMemoryBytes > 0;

  const nowTiles = [
    tile(
      'Active notes',
      num(current.burnNotes + current.timedNotes),
      detail(breakdown([[current.burnNotes, 'read-once'], [current.timedNotes, 'timed']]))
    ),
    tile(
      'Stored images',
      num(current.imageFiles),
      meter(current.reservedImageBytes / current.maxImageBytes),
      detail(`${bytes(current.reservedImageBytes)} of ${bytes(current.maxImageBytes)} cap`)
    ),
    tile(
      'Disk free',
      bytes(current.diskFreeBytes),
      current.diskFreeBytes < remainingImageBytes
        ? detail(`Less than the ${bytes(remainingImageBytes)} the image cap still allows`, 'tile-detail warning')
        : detail('on the image volume')
    ),
    tile(
      'Redis memory',
      current.redisMemoryBytes === null ? '—' : bytes(current.redisMemoryBytes),
      redisCap ? meter(current.redisMemoryBytes / current.redisMaxMemoryBytes) : '',
      detail(redisCap ? `of ${bytes(current.redisMaxMemoryBytes)} cap, for notes and counters` : 'notes and counters')
    ),
  ];

  const sum = (field) => total(daily, field);
  const rangeTiles = [
    tile(
      'Created',
      num(sum('created')),
      detail(breakdown(MODES.map(([mode, label]) => [sum(`created:${mode}`), label]))),
      detail(breakdown([[sum('created:password'), 'with password'], [sum('created:image'), 'with image']]))
    ),
    tile('Opened', num(sum('opened')), detail(breakdown([[sum('burned'), 'burned after reading']]))),
    tile('Image uploads', num(sum('uploads')), detail(breakdown([[sum('created:image'), 'attached to notes']]))),
    tile('Rate-limited', num(sum('rateLimited')), detail('requests turned away')),
  ];

  // Both charts count notes, so they share one scale and compare at a glance.
  const ticks = axisTicks(Math.max(...daily.map((day) => Math.max(count(day, 'created'), count(day, 'opened')))));
  const createdChart = chart({
    title: 'Notes created per day',
    field: 'created',
    daily,
    ticks,
    tip: (day) =>
      [
        longDay(day.date),
        `${num(count(day, 'created'))} created`,
        breakdown(MODES.map(([mode, label]) => [count(day, `created:${mode}`), label])),
        breakdown([[count(day, 'created:password'), 'with password'], [count(day, 'created:image'), 'with image']]),
      ]
        .filter(Boolean)
        .join('\n'),
  });
  const openedChart = chart({
    title: 'Notes opened per day',
    field: 'opened',
    daily,
    ticks,
    tip: (day) =>
      [longDay(day.date), `${num(count(day, 'opened'))} opened`, breakdown([[count(day, 'burned'), 'burned after reading']])]
        .filter(Boolean)
        .join('\n'),
  });

  const columns = ['created', 'opened', 'burned', 'uploads', 'rateLimited'];
  const rows = daily
    .toReversed()
    .map(
      (day) =>
        `<tr><th scope="row">${esc(longDay(day.date))}</th>` +
        columns.map((field) => `<td${count(day, field) ? '' : ' class="zero"'}>${num(count(day, field))}</td>`).join('') +
        '</tr>'
    )
    .join('\n            ');

  const rangeLinks = ranges
    .map((n) => `<a href="?days=${n}"${n === days ? ' aria-current="page"' : ''}>${n} days</a>`)
    .join('');

  return `<!doctype html>
<html lang="en">

<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <meta name="color-scheme" content="light dark" />
  <meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)" />
  <meta name="theme-color" content="#111111" media="(prefers-color-scheme: dark)" />
  <meta name="robots" content="noindex" />
  <title>Stats — sendnote</title>
  <link rel="icon" type="image/png" sizes="96x96" href="/favicons/favicon-96x96.png" />
  <link rel="icon" type="image/svg+xml" href="/favicons/favicon.svg" />
  <link rel="shortcut icon" href="/favicon.ico" />
  <link rel="apple-touch-icon" sizes="180x180" href="/favicons/apple-touch-icon.png" />
  <link rel="stylesheet" href="${STYLE_URL}" />
  <script src="${SCRIPT_URL}" defer></script>
</head>

<body>
  <main class="wrap page-admin">
    <header class="brand">
      <div class="brand-id">
        <svg class="brand-logo" viewBox="0 0 480 480" aria-hidden="true">
          <path d="M0 80A80 80 0 0 1 160 80V240A80 80 0 0 0 320 240A80 80 0 0 1 480 240V400A80 80 0 0 1 400 480H80A80 80 0 0 1 0 400Z"></path>
        </svg>
        <h1><a href="/">sendnote</a></h1>
      </div>
      <p class="tag">Stats</p>
    </header>

    <section class="stats-section" aria-labelledby="now-heading">
      <h2 id="now-heading">Right now</h2>
      <dl class="tiles">
        ${nowTiles.join('\n        ')}
      </dl>
    </section>

    <section class="stats-section" aria-labelledby="range-heading">
      <div class="section-head">
        <h2 id="range-heading">Last ${days} days</h2>
        <nav class="range" aria-label="Range">${rangeLinks}</nav>
      </div>
      <dl class="tiles">
        ${rangeTiles.join('\n        ')}
      </dl>
${createdChart}
${openedChart}
      <details class="table-view">
        <summary>Table view</summary>
        <div class="table-scroll">
          <table class="stats-table">
            <thead>
              <tr><th scope="col">Day (UTC)</th><th scope="col">Created</th><th scope="col">Opened</th><th scope="col">Burned</th><th scope="col">Uploads</th><th scope="col">Rate-limited</th></tr>
            </thead>
            <tbody>
            ${rows}
            </tbody>
          </table>
        </div>
      </details>
    </section>
  </main>

  <footer class="foot">
    <p>Counts are per UTC day and kept for 90 days. No IPs, note IDs or contents are recorded.</p>
  </footer>
</body>

</html>
`;
}

module.exports = { renderAdminPage, assetUrl };
