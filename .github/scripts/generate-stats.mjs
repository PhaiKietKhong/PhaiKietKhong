import fs from 'node:fs';
import path from 'node:path';

const USERNAME = process.env.GITHUB_USERNAME || 'PhaiKietKhong';
const TOKEN = process.env.GITHUB_TOKEN || '';
const OUT_DIR = process.env.OUT_DIR || 'dist';

const headers = {
  'User-Agent': 'profile-stats-generator',
  Accept: 'application/vnd.github+json',
  ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}),
};

async function fetchJson(url, options = {}) {
  const res = await fetch(url, { ...options, headers: { ...headers, ...(options.headers || {}) } });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

async function fetchGraphQLStats() {
  if (!TOKEN) return null;
  const query = `
    query($login: String!) {
      user(login: $login) {
        repositories(ownerAffiliations: OWNER, isFork: false, first: 100) {
          totalCount
          nodes {
            stargazerCount
            languages(first: 10, orderBy: { field: SIZE, direction: DESC }) {
              edges {
                size
                node { name }
              }
            }
          }
        }
        pullRequests(first: 1) { totalCount }
        contributionsCollection {
          totalCommitContributions
          restrictedContributionsCount
          contributionCalendar {
            totalContributions
            weeks {
              contributionDays {
                contributionCount
                date
              }
            }
          }
        }
      }
    }
  `;
  const data = await fetchJson('https://api.github.com/graphql', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables: { login: USERNAME } }),
  });
  if (data.errors) throw new Error(JSON.stringify(data.errors));
  return data.data.user;
}

async function fetchStreakStatsFallback() {
  try {
    const res = await fetch(`https://streak-stats.demolab.com?user=${USERNAME}`, {
      headers: { 'User-Agent': 'profile-stats-generator' },
    });
    const svg = await res.text();
    const nums = [...svg.matchAll(/<text[^>]*>\s*([0-9,]+)\s*<\/text>/g)].map((m) =>
      parseInt(m[1].replace(/,/g, ''), 10)
    );
    // Order in streak-stats SVG: totalContributions, currentStreak, longestStreak
    return {
      totalContributions: nums[0] || 0,
      longestStreak: nums[2] || 0,
    };
  } catch {
    return { totalContributions: 0, longestStreak: 0 };
  }
}

function calcLongestStreak(weeks) {
  let longest = 0;
  let cur = 0;
  for (const w of weeks) {
    for (const d of w.contributionDays) {
      if (d.contributionCount > 0) {
        cur++;
        if (cur > longest) longest = cur;
      } else {
        cur = 0;
      }
    }
  }
  return longest;
}

async function gatherData() {
  const streakInfo = await fetchStreakStatsFallback();
  const gql = await fetchGraphQLStats().catch(() => null);

  const langMap = new Map();
  let reposCount = 0;
  let commitsCount = 0;
  let prsCount = 0;
  let contribsCount = streakInfo.totalContributions;
  let longestStreak = streakInfo.longestStreak;

  if (gql) {
    reposCount = gql.repositories.totalCount;
    prsCount = gql.pullRequests.totalCount;
    const cc = gql.contributionsCollection;
    commitsCount = (cc.totalCommitContributions || 0) + (cc.restrictedContributionsCount || 0);
    if (!contribsCount) contribsCount = cc.contributionCalendar.totalContributions || commitsCount;
    const gqlStreak = calcLongestStreak(cc.contributionCalendar.weeks || []);
    if (gqlStreak > longestStreak) longestStreak = gqlStreak;

    for (const repo of gql.repositories.nodes) {
      for (const edge of repo.languages.edges) {
        const name = edge.node.name;
        langMap.set(name, (langMap.get(name) || 0) + edge.size);
      }
    }
  } else {
    // Public REST fallback (works locally without a token)
    const repos = await fetchJson(`https://api.github.com/users/${USERNAME}/repos?per_page=100`);
    const ownRepos = repos.filter((r) => !r.fork);
    reposCount = ownRepos.length;
    for (const r of ownRepos) {
      const langs = await fetchJson(r.languages_url);
      for (const [name, size] of Object.entries(langs)) {
        langMap.set(name, (langMap.get(name) || 0) + size);
      }
    }
    try {
      const prSearch = await fetchJson(`https://api.github.com/search/issues?q=author:${USERNAME}+type:pr&per_page=1`);
      prsCount = prSearch.total_count || 0;
    } catch {
      prsCount = 0;
    }
    // Pull last-year commits from github-readme-stats fallback if no GraphQL token
    try {
      const statsSvg = await (
        await fetch(`https://github-readme-stats.vercel.app/api?username=${USERNAME}&count_private=true`)
      ).text();
      const cm = statsSvg.match(/Total Commits[^:]*:\s*(\d+)/i);
      const pm = statsSvg.match(/Total PRs:\s*(\d+)/i);
      if (cm) commitsCount = parseInt(cm[1], 10);
      if (pm && !prsCount) prsCount = parseInt(pm[1], 10);
    } catch {
      commitsCount = 0;
    }
  }

  // Sort languages & keep top 5 + Other
  const sortedLangs = [...langMap.entries()].sort((a, b) => b[1] - a[1]);
  const totalBytes = sortedLangs.reduce((acc, [, v]) => acc + v, 0) || 1;
  const topLangs = sortedLangs.slice(0, 4).map(([name, bytes]) => ({
    name,
    bytes,
    pct: (bytes / totalBytes) * 100,
  }));
  const otherBytes = sortedLangs.slice(4).reduce((acc, [, v]) => acc + v, 0);
  if (otherBytes > 0) {
    topLangs.push({ name: 'Other', bytes: otherBytes, pct: (otherBytes / totalBytes) * 100 });
  }

  return {
    stats: [
      { label: 'contribs', value: contribsCount },
      { label: 'commits', value: commitsCount },
      { label: 'PRs', value: prsCount },
      { label: 'repos', value: reposCount },
      { label: 'streak', value: longestStreak },
    ],
    languages: topLangs,
    totalBytes,
    reposCount,
  };
}

function allocateWaffleTiles(languages) {
  if (!languages.length) return [];
  // Ensure every present language gets at least 1 tile, sum === 100
  const raw = languages.map((l) => Math.max(1, Math.round(l.pct)));
  let diff = 100 - raw.reduce((a, b) => a + b, 0);
  while (diff !== 0) {
    const idx = diff > 0 ? 0 : raw.findIndex((v) => v > 1);
    if (idx === -1) break;
    raw[idx] += diff > 0 ? 1 : -1;
    diff += diff > 0 ? -1 : 1;
  }
  return languages.map((l, i) => ({ ...l, tiles: raw[i] }));
}

function escapeXml(str) {
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function formatBytes(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function buildSvg(data, theme) {
  const isDark = theme === 'dark';
  const palette = isDark
    ? {
        cardBg: '#121113',
        border: '#322f35',
        prompt: '#e78a53',
        title: '#f5f1ec',
        valueText: '#f5f1ec',
        labelText: '#9a958e',
        mutedText: '#6f6a64',
        legendText: '#e8e3dc',
        legendPct: '#9a958e',
        // Bottom -> top warm terracotta bar gradient (12 rows)
        barShades: [
          '#693519',
          '#7a3e1f',
          '#8c4925',
          '#9e532b',
          '#b05e30',
          '#c26a37',
          '#d1753f',
          '#de8049',
          '#e78a53',
          '#ed9763',
          '#f3a677',
          '#f8b990',
        ],
        // Language colors matched to #e78a53 + #5f8787 palette
        langColors: ['#e78a53', '#5f8787', '#8db3b3', '#d9a05b', '#6d6870'],
        langShades: [
          ['#f3a677', '#ed9662', '#e78a53', '#dc7f49', '#cf7440'],
          ['#77a1a1', '#6b9494', '#5f8787', '#537979', '#486b6b'],
          ['#a3c7c7', '#97bcbc', '#8db3b3', '#7ea4a4', '#709696'],
          ['#e6b373', '#dfb068', '#d9a05b', '#c9914d', '#b88240'],
          ['#7d7880', '#757078', '#6d6870', '#625d65', '#58535b'],
        ],
      }
    : {
        cardBg: '#fbf9f7',
        border: '#dfd6cc',
        prompt: '#c96a33',
        title: '#121113',
        valueText: '#121113',
        labelText: '#6b6560',
        mutedText: '#8c857e',
        legendText: '#1f1d20',
        legendPct: '#6b6560',
        barShades: [
          '#8c441e',
          '#9c4d22',
          '#ab5627',
          '#ba602d',
          '#c76934',
          '#d1723c',
          '#da7a44',
          '#e1824c',
          '#e78a53',
          '#ec9561',
          '#f0a271',
          '#f5b286',
        ],
        langColors: ['#df7e46', '#5f8787', '#7fa8a8', '#c98e49', '#8a848c'],
        langShades: [
          ['#ef9f6e', '#e9925e', '#df7e46', '#d3723b', '#c46630'],
          ['#749e9e', '#699292', '#5f8787', '#527878', '#466a6a'],
          ['#95bcbc', '#8ab2b2', '#7fa8a8', '#719b9b', '#648e8e'],
          ['#dda562', '#d39a55', '#c98e49', '#ba803d', '#aa7232'],
          ['#9a949c', '#928c94', '#8a848c', '#7e7880', '#726c74'],
        ],
      };

  const W = 840;
  const H = 232;
  const cardW = 412;
  const rightX = 428;
  const mono = "'JetBrains Mono', 'Fira Code', 'Cascadia Code', ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace";

  // ---- Left card: $ git stats (5 pixel-block bar columns) ----
  const maxVal = Math.max(...data.stats.map((s) => s.value), 1);
  const maxRows = 12;
  const colsPerBar = 4;
  const cell = 8;
  const gap = 2;
  const barW = colsPerBar * cell + (colsPerBar - 1) * gap; // 38px
  const baseBottomY = 194;
  const colCenters = [58, 132, 206, 280, 354];

  const barsSvg = data.stats
    .map((stat, idx) => {
      const cx = colCenters[idx];
      const left = cx - barW / 2;
      // Smooth power scaling so every non-zero bar looks balanced like the reference
      let rows = 0;
      if (stat.value > 0) {
        const ratio = Math.pow(stat.value / maxVal, 0.42);
        rows = Math.max(2, Math.min(maxRows, Math.round(ratio * maxRows)));
      }

      const cells = [];
      for (let r = 0; r < rows; r++) {
        const y = baseBottomY - (r + 1) * cell - r * gap;
        const fill = palette.barShades[Math.min(palette.barShades.length - 1, r)];
        for (let c = 0; c < colsPerBar; c++) {
          const x = left + c * (cell + gap);
          cells.push(`<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${cell}" height="${cell}" rx="1.5" fill="${fill}" />`);
        }
      }

      const topY = rows > 0 ? baseBottomY - rows * cell - (rows - 1) * gap : baseBottomY;
      const valY = topY - 9;

      return `
    <!-- Bar: ${stat.label} -->
    <g class="bar-${idx}">
      ${cells.join('\n      ')}
      <text x="${cx}" y="${valY.toFixed(1)}" fill="${palette.valueText}" font-family="${mono}" font-size="12" font-weight="700" text-anchor="middle">${stat.value}</text>
      <text x="${cx}" y="213" fill="${palette.labelText}" font-family="${mono}" font-size="11" font-weight="500" text-anchor="middle">${escapeXml(stat.label)}</text>
    </g>`;
    })
    .join('\n');

  // ---- Right card: $ cloc --languages (10x10 waffle grid + legend) ----
  const langsWithTiles = allocateWaffleTiles(data.languages);
  const tileOwner = [];
  langsWithTiles.forEach((l, li) => {
    for (let t = 0; t < l.tiles; t++) tileOwner.push(li);
  });

  const gridLeft = rightX + 22; // 450
  const gridTop = 52;
  const wCell = 13;
  const wGap = 2.5;
  const waffleBands = Array.from({ length: 10 }, () => []);
  for (let row = 0; row < 10; row++) {
    for (let col = 0; col < 10; col++) {
      const idx = row * 10 + col;
      const owner = tileOwner[idx] ?? 0;
      const shadeArr = palette.langShades[owner % palette.langShades.length];
      const shadeIdx = Math.min(shadeArr.length - 1, Math.floor(row / 2));
      const fill = shadeArr[shadeIdx];
      const x = gridLeft + col * (wCell + wGap);
      const y = gridTop + row * (wCell + wGap);
      const band = Math.min(9, Math.floor((row + col) / 2));
      waffleBands[band].push(`<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${wCell}" height="${wCell}" rx="2" fill="${fill}" />`);
    }
  }
  const waffleSvg = waffleBands
    .map((rects, b) => `<g class="wf-${b}">${rects.join('')}</g>`)
    .join('\n      ');

  const legendX = gridLeft + 10 * wCell + 9 * wGap + 24; // ~626.5
  const legendRightX = rightX + cardW - 22; // 818
  const legendItems = langsWithTiles
    .map((l, i) => {
      const y = 66 + i * 28;
      const color = palette.langColors[i % palette.langColors.length];
      return `
      <g class="lg-${i}">
        <rect x="${legendX.toFixed(1)}" y="${y - 9}" width="10" height="10" rx="2" fill="${color}" />
        <text x="${(legendX + 17).toFixed(1)}" y="${y}" fill="${palette.legendText}" font-family="${mono}" font-size="12" font-weight="600">${escapeXml(l.name)}</text>
        <text x="${legendRightX}" y="${y}" fill="${palette.legendPct}" font-family="${mono}" font-size="11.5" font-weight="500" text-anchor="end">${l.pct.toFixed(1)}%</text>
      </g>`;
    })
    .join('\n');

  const barChartIcon = `<svg x="20" y="17.5" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="${palette.prompt}" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><line x1="18" x2="18" y1="20" y2="10"/><line x1="12" x2="12" y1="20" y2="4"/><line x1="6" x2="6" y1="20" y2="14"/></svg>`;
  const pieChartIcon = `<svg x="${rightX + 20}" y="17.5" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="${palette.prompt}" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M21.21 15.89A10 10 0 1 1 8 2.83"/><path d="M22 12A10 10 0 0 0 12 2v10z"/></svg>`;
  const ease = 'cubic-bezier(0.22, 1, 0.36, 1)';
  const loop = 16;

  const wfCss = Array.from({ length: 10 }, (_, b) => `.wf-${b} { animation: waveDrop ${loop}s linear ${(1.20 + b * 0.09).toFixed(2)}s infinite both; }`).join('\n    ');
  const lgCss = langsWithTiles.map((_, i) => `.lg-${i} { animation: waveDrop ${loop}s linear ${(1.35 + i * 0.16).toFixed(2)}s infinite both; }`).join('\n    ');
  const reduceList = [
    '.stats-left', '.stats-hdr', '.bar-0', '.bar-1', '.bar-2', '.bar-3', '.bar-4',
    '.langs-right', '.langs-hdr', '.lg-sum',
    ...Array.from({ length: 10 }, (_, b) => `.wf-${b}`),
    ...langsWithTiles.map((_, i) => `.lg-${i}`),
  ].join(', ');

  return `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" fill="none" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <clipPath id="stats_left_clip_${theme}">
      <rect x="0.5" y="0.5" width="${cardW - 1}" height="${H - 1}" rx="6" ry="6" />
    </clipPath>
    <clipPath id="langs_right_clip_${theme}">
      <rect x="${rightX + 0.5}" y="0.5" width="${cardW - 1}" height="${H - 1}" rx="6" ry="6" />
    </clipPath>
  </defs>
  <style>
    @keyframes cardFadeIn {
      from { opacity: 0; transform: translateY(-6px); }
      to   { opacity: 1; transform: translateY(0); }
    }
    @keyframes waveDrop {
      0%     { opacity: 0; transform: translateY(-24px); animation-timing-function: ${ease}; }
      3.8%   { opacity: 1; transform: translateY(2px);   animation-timing-function: ease-out; }
      5.2%   { opacity: 1; transform: translateY(0); }
      91%    { opacity: 1; transform: translateY(0);     animation-timing-function: ease-in; }
      95.5%  { opacity: 0; transform: translateY(12px); }
      100%   { opacity: 0; transform: translateY(-24px); }
    }
    .stats-left  { animation: cardFadeIn 0.65s ${ease} 0.60s both; }
    .stats-hdr   { animation: waveDrop ${loop}s linear 0.85s infinite both; }
    .bar-0       { animation: waveDrop ${loop}s linear 1.05s infinite both; }
    .bar-1       { animation: waveDrop ${loop}s linear 1.21s infinite both; }
    .bar-2       { animation: waveDrop ${loop}s linear 1.37s infinite both; }
    .bar-3       { animation: waveDrop ${loop}s linear 1.53s infinite both; }
    .bar-4       { animation: waveDrop ${loop}s linear 1.69s infinite both; }
    .langs-right { animation: cardFadeIn 0.65s ${ease} 0.78s both; }
    .langs-hdr   { animation: waveDrop ${loop}s linear 1.02s infinite both; }
    ${wfCss}
    ${lgCss}
    .lg-sum      { animation: waveDrop ${loop}s linear ${(1.35 + langsWithTiles.length * 0.16).toFixed(2)}s infinite both; }
    @media (prefers-reduced-motion: reduce) {
      ${reduceList} { animation: none !important; opacity: 1 !important; transform: none !important; }
    }
  </style>

  <!-- Left Card: git stats -->
  <g class="stats-left">
    <g clip-path="url(#stats_left_clip_${theme})">
      <rect x="0" y="0" width="${cardW}" height="${H}" fill="${palette.cardBg}" />
      <g class="stats-hdr">
        ${barChartIcon}
        <text x="44" y="30" font-family="${mono}" font-size="13.5" font-weight="700">
          <tspan fill="${palette.prompt}">$</tspan><tspan fill="${palette.title}"> git stats</tspan>
        </text>
      </g>
      ${barsSvg}
    </g>
    <rect x="0.5" y="0.5" width="${cardW - 1}" height="${H - 1}" rx="6" ry="6" fill="none" stroke="${palette.border}" stroke-width="1" />
  </g>

  <!-- Right Card: cloc languages -->
  <g class="langs-right">
    <g clip-path="url(#langs_right_clip_${theme})">
      <rect x="${rightX}" y="0" width="${cardW}" height="${H}" fill="${palette.cardBg}" />
      <g class="langs-hdr">
        ${pieChartIcon}
        <text x="${rightX + 44}" y="30" font-family="${mono}" font-size="13.5" font-weight="700">
          <tspan fill="${palette.prompt}">$</tspan><tspan fill="${palette.title}"> cloc --languages</tspan>
        </text>
      </g>
      ${waffleSvg}
      ${legendItems}
      <text class="lg-sum" x="${legendX.toFixed(1)}" y="198" fill="${palette.mutedText}" font-family="${mono}" font-size="10.5">${escapeXml(formatBytes(data.totalBytes))} &#183; ${data.reposCount} repos</text>
    </g>
    <rect x="${rightX + 0.5}" y="0.5" width="${cardW - 1}" height="${H - 1}" rx="6" ry="6" fill="none" stroke="${palette.border}" stroke-width="1" />
  </g>
</svg>
`;
}

function wrapSnakeCard(snakeFile, outFile, theme) {
  if (!fs.existsSync(snakeFile)) return;
  const raw = fs.readFileSync(snakeFile, 'utf8').trim();
  const isDark = theme === 'dark';
  const cardBg = isDark ? '#121113' : '#fbf9f7';
  const border = isDark ? '#322f35' : '#dfd6cc';
  const prompt = isDark ? '#e78a53' : '#c96a33';
  const title = isDark ? '#f5f1ec' : '#121113';
  const mono = "'JetBrains Mono', 'Fira Code', 'Cascadia Code', ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace";
  const ease = 'cubic-bezier(0.22, 1, 0.36, 1)';

  const vbMatch = raw.match(/viewBox="([^"]+)"/);
  const vb = vbMatch ? vbMatch[1] : '-16 -32 880 192';
  const nested = raw.replace(
    /^<svg\b[^>]*>/,
    `<svg x="16" y="38" width="808" height="176" viewBox="${vb}" xmlns="http://www.w3.org/2000/svg">`
  );

  const activityIcon = `<svg x="20" y="17.5" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="${prompt}" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2"/></svg>`;

  const doc = `<svg width="840" height="218" viewBox="0 0 840 218" fill="none" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <clipPath id="snk_clip_${theme}">
      <rect x="0.5" y="0.5" width="839" height="217" rx="6" ry="6" />
    </clipPath>
  </defs>
  <style>
    @keyframes snkCardIn {
      from { opacity: 0; transform: translateY(-6px); }
      to   { opacity: 1; transform: translateY(0); }
    }
    @keyframes snkHdrWave {
      0%     { opacity: 0; transform: translateY(-20px); animation-timing-function: ${ease}; }
      3.8%   { opacity: 1; transform: translateY(2px);   animation-timing-function: ease-out; }
      5.2%   { opacity: 1; transform: translateY(0); }
      91%    { opacity: 1; transform: translateY(0);     animation-timing-function: ease-in; }
      95.5%  { opacity: 0; transform: translateY(10px); }
      100%   { opacity: 0; transform: translateY(-20px); }
    }
    @keyframes snkBodyDrop {
      from { opacity: 0; transform: translateY(-12px); }
      to   { opacity: 1; transform: translateY(0); }
    }
    .snk-shell { animation: snkCardIn 0.65s ${ease} 0.95s both; }
    .snk-hdr   { animation: snkHdrWave 16s linear 1.15s infinite both; }
    .snk-inner { animation: snkBodyDrop 0.85s ${ease} 1.30s both; }
    @media (prefers-reduced-motion: reduce) {
      .snk-shell, .snk-hdr, .snk-inner { animation: none !important; opacity: 1 !important; transform: none !important; }
    }
  </style>
  <g class="snk-shell">
    <g clip-path="url(#snk_clip_${theme})">
      <rect x="0" y="0" width="840" height="218" fill="${cardBg}" />
      <g class="snk-hdr">
        ${activityIcon}
        <text x="44" y="30" font-family="${mono}" font-size="13.5" font-weight="700">
          <tspan fill="${prompt}">$</tspan><tspan fill="${title}"> git log --graph</tspan>
        </text>
      </g>
      <g class="snk-inner">
        ${nested}
      </g>
    </g>
    <rect x="0.5" y="0.5" width="839" height="217" rx="6" ry="6" fill="none" stroke="${border}" stroke-width="1" />
  </g>
</svg>
`;
  fs.writeFileSync(outFile, doc, 'utf8');
}

async function main() {
  const data = await gatherData();
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const darkSvg = buildSvg(data, 'dark');
  const lightSvg = buildSvg(data, 'light');

  fs.writeFileSync(path.join(OUT_DIR, 'git-stats-dark.svg'), darkSvg, 'utf8');
  fs.writeFileSync(path.join(OUT_DIR, 'git-stats-light.svg'), lightSvg, 'utf8');

  wrapSnakeCard(path.join(OUT_DIR, 'github-snake-dark.svg'), path.join(OUT_DIR, 'snake-card-dark.svg'), 'dark');
  wrapSnakeCard(path.join(OUT_DIR, 'github-snake.svg'), path.join(OUT_DIR, 'snake-card-light.svg'), 'light');

  console.log('Generated git-stats & snake-card SVGs:', JSON.stringify(data.stats));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
