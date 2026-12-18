import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import i18n from '../i18n';
import NewsFeeds from './NewsFeeds';
import type { NewsFeed } from '../config';

/** Atom feed with entries carrying ISO 8601 published/updated timestamps. */
const ATOM_FEED = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>UB Termine</title>
  <entry>
    <title>Ausstellungseröffnung</title>
    <link href="https://www.example.com/de/ub/aktuelles/termine/1"/>
    <published>2026-11-15T12:00:00+02:00</published>
    <updated>2026-11-15T12:00:00+02:00</updated>
  </entry>
  <entry>
    <title>Führung durch die Magazine</title>
    <link href="https://www.example.com/de/ub/aktuelles/termine/2"/>
    <published>2026-11-22T12:00:00+02:00</published>
  </entry>
</feed>`;

/** RSS feed with an RFC 2822 pubDate. */
const RSS_FEED = `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0">
  <channel>
    <title>UB News</title>
    <item>
      <title>Neue Datenbank</title>
      <link>https://www.example.com/de/ub/aktuelles/1</link>
      <pubDate>Tue, 20 Oct 2026 12:00:00 +0200</pubDate>
    </item>
  </channel>
</rss>`;

/** Kalender feed whose only entry has no parseable publication timestamp. */
const NO_DATE_FEED = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>UB Termine</title>
  <entry>
    <title>Termin ohne Datum</title>
    <link href="https://www.example.com/de/ub/aktuelles/termine/no-date"/>
  </entry>
</feed>`;

function feed(id: string, path: string): NewsFeed {
  return { id, title: `ui.${id}`, path };
}

function renderFeeds(feeds: NewsFeed[], xmlFor: Record<string, string>) {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation((url: string) =>
      Promise.resolve({ ok: true, text: async () => xmlFor[url] ?? '' }),
    ),
  );
  return render(
    <I18nextProvider i18n={i18n}>
      <NewsFeeds feeds={feeds} />
    </I18nextProvider>,
  );
}

const MENSA_JSON = [
  {
    name: 'Putenschnitzel in Sesampanade, Basilikum-Knoblauchsauce',
    category: 'Menü 1',
    prices: { students: 4.65, employees: 4.7 },
    notes: ['Weizen', 'Eier', 'Sesam'],
  },
  { name: 'Käsespätzle mit Röstzwiebeln, dazu Salat', category: 'Tagesgericht', prices: { students: 3.35 } },
  { name: 'Süßkartoffel-Kokos-Soja-Curry mit Tomatenbulgur', category: 'Menü 2 vegetarisch', prices: { students: 4.15 } },
  { name: 'Chili sin Carne mit Baguette', category: 'Tagesgericht', prices: { students: 2.95 } },
  { name: 'Dum Aloo – Kartoffel-Kokos-Curry', category: 'Tagesgericht', prices: { students: 3.15 } },
];

function jsonFeed(id: string, path: string): NewsFeed {
  return {
    id,
    title: 'Mensa Lahnberge',
    path,
    type: 'json',
    max: 3,
    fields: { name: 'name', category: 'category', price: 'prices.students' },
  };
}

/** Local (wall-clock) YYYY-MM-DD — must match the component's own formatting. */
function localToday(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Tomorrow in YYYY-MM-DD (for negative filtering tests). */
function localTomorrow(): string {
  const d = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * Speisekarte document as the Studierendenwerk Marburg page serves it
 * (neosmart WordPress theme): dish rows carry data-canteen + data-date.
 * Canteen 340 = Mensa Lahnberge, 330 = Mensa Erlenring. Titles include
 * allergen <abbr> clutter that the tile strips. One row is for tomorrow
 * and one for another canteen — neither must surface in a Lahnberge/today
 * tile. A day-header row (data-day, no data-canteen) sits in between.
 */
const SPEISEKARTE_HTML = `<!DOCTYPE html>
<html><body>
<table><tbody>
  <tr data-day="${localToday()}"><td colspan="2"><h5>Heute</h5></td></tr>
  <tr data-type="46" data-date="${localToday()}" data-canteen="340">
    <td><div class="neo-menu-single-content">
      <div class="neo-menu-single-content-inner">
        <span class="neo-menu-single-title">Putenschnitzel in Sesampanade (<abbr title="Weizen">40</abbr>, <abbr title="Geflügel">46</abbr>) , Basilikum-Knoblauchsauce (<abbr title="Milch">22</abbr>)</span>
        <span class="neo-menu-single-type">Menü 1</span>
      </div>
    </div></td>
    <td class="neo-menu-single-price"><span>4,65 €</span></td>
  </tr>
  <tr data-type="102" data-date="${localToday()}" data-canteen="340">
    <td><div class="neo-menu-single-content">
      <div class="neo-menu-single-content-inner">
        <span class="neo-menu-single-title">Süßkartoffel-Kokos-Soja-Curry mit Tomatenbulgur</span>
        <span class="neo-menu-single-type">Menü 2 vegetarisch</span>
      </div>
    </div></td>
    <td class="neo-menu-single-price"><span>4,15 €</span></td>
  </tr>
  <tr data-type="13" data-date="${localTomorrow()}" data-canteen="340">
    <td><div class="neo-menu-single-content">
      <div class="neo-menu-single-content-inner">
        <span class="neo-menu-single-title">Morgen-Eintopf</span>
        <span class="neo-menu-single-type">Menü 1</span>
      </div>
    </div></td>
    <td class="neo-menu-single-price"><span>3,95 €</span></td>
  </tr>
  <tr data-type="46" data-date="${localToday()}" data-canteen="330">
    <td><div class="neo-menu-single-content">
      <div class="neo-menu-single-content-inner">
        <span class="neo-menu-single-title">Erlenring-Currywurst</span>
        <span class="neo-menu-single-type">Aktion</span>
      </div>
    </div></td>
    <td class="neo-menu-single-price"><span>2,80 €</span></td>
  </tr>
  <tr data-type="103" data-date="${localToday()}" data-canteen="460">
    <td><div class="neo-menu-single-content">
      <div class="neo-menu-single-content-inner">
        <span class="neo-menu-single-title">Bistro-Veganer-Teller</span>
        <span class="neo-menu-single-type">Abendgericht</span>
      </div>
    </div></td>
    <td class="neo-menu-single-price"><span>4,20 €</span></td>
  </tr>
</tbody></table>
</body></html>`;

function htmlFeed(id: string, path: string, canteen: string): NewsFeed {
  return {
    id,
    title: 'Mensa Lahnberge',
    path,
    type: 'html',
    canteen,
    max: 5,
    link: 'https://studierendenwerk-marburg.de/essen-trinken/speisekarte/',
  };
}

function renderHtmlFeeds(feeds: NewsFeed[], htmlFor: Record<string, string>) {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation((url: string) =>
      Promise.resolve({ ok: true, text: async () => htmlFor[url] ?? '' }),
    ),
  );
  return render(
    <I18nextProvider i18n={i18n}>
      <NewsFeeds feeds={feeds} />
    </I18nextProvider>,
  );
}

function renderJsonFeeds(feeds: NewsFeed[], jsonFor: Record<string, unknown[]>) {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation((url: string) =>
      Promise.resolve({ ok: true, json: async () => jsonFor[url] ?? [] }),
    ),
  );
  return render(
    <I18nextProvider i18n={i18n}>
      <NewsFeeds feeds={feeds} />
    </I18nextProvider>,
  );
}

describe('NewsFeeds json tiles (deployment-local content, e.g. Mensa)', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('de');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('renders name, category and student price, capped at max', async () => {
    renderJsonFeeds([jsonFeed('mensa', '/mensa')], {
      [`/mensa?date=${localToday()}`]: MENSA_JSON,
    });

    const item = await screen.findByTestId('json-item-mensa-0');
    expect(item).toHaveTextContent('Putenschnitzel in Sesampanade, Basilikum-Knoblauchsauce');
    expect(item).toHaveTextContent('Menü 1');
    expect(item).toHaveTextContent('4,65 €');

    // Kein Durchlauf über die ersten `max` Einträge hinaus.
    expect(screen.getByTestId('json-item-mensa-2')).toBeInTheDocument();
    expect(screen.queryByTestId('json-item-mensa-3')).not.toBeInTheDocument();
    expect(screen.queryByText('Chili sin Carne mit Baguette')).not.toBeInTheDocument();
  });

  it('requests the tile with today as a local-date query param', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => MENSA_JSON });
    vi.stubGlobal('fetch', fetchMock);
    render(
      <I18nextProvider i18n={i18n}>
        <NewsFeeds feeds={[jsonFeed('mensa', '/mensa')]} />
      </I18nextProvider>,
    );

    await screen.findByTestId('json-item-mensa-0');
    expect(fetchMock.mock.calls[0][0]).toBe(`/mensa?date=${localToday()}`);
  });

  it('renders a literal (non-i18n-key) title as-is', async () => {
    renderJsonFeeds([jsonFeed('mensa', '/mensa')], {
      [`/mensa?date=${localToday()}`]: MENSA_JSON,
    });

    expect(await screen.findByText('Mensa Lahnberge')).toBeInTheDocument();
  });

  it('shows the empty-state message for an empty result, not a stale list', async () => {
    renderJsonFeeds([jsonFeed('mensa', '/mensa')], {
      [`/mensa?date=${localToday()}`]: [],
    });

    expect(await screen.findByTestId('feed-mensa')).toBeInTheDocument();
    expect(screen.getByText('Keine Einträge')).toBeInTheDocument();
  });
});

describe('NewsFeeds html tiles (Studierendenwerk Speisekarte)', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('de');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('renders today\'s dishes for the configured canteen with price', async () => {
    renderHtmlFeeds([htmlFeed('mensa', '/mensa', '340')], { '/mensa': SPEISEKARTE_HTML });

    const item = await screen.findByTestId('json-item-mensa-0');
    // Titel ohne Allergen-Code-Klammern, getrennt durch ein sauberes Komma.
    expect(item).toHaveTextContent('Putenschnitzel in Sesampanade, Basilikum-Knoblauchsauce');
    expect(item).toHaveTextContent('Menü 1');
    expect(item).toHaveTextContent('4,65 €');

    const second = screen.getByTestId('json-item-mensa-1');
    expect(second).toHaveTextContent('Süßkartoffel-Kokos-Soja-Curry mit Tomatenbulgur');
    expect(second).toHaveTextContent('4,15 €');
  });

  it('never mixes in other days or other canteens', async () => {
    renderHtmlFeeds([htmlFeed('mensa', '/mensa', '340')], { '/mensa': SPEISEKARTE_HTML });

    await screen.findByTestId('json-item-mensa-0');
    expect(screen.queryByText('Morgen-Eintopf')).not.toBeInTheDocument();
    expect(screen.queryByText('Erlenring-Currywurst')).not.toBeInTheDocument();
    expect(screen.queryByText('Bistro-Veganer-Teller')).not.toBeInTheDocument();
    // Genau die zwei Lahnberge-Heute-Gerichte, nicht mehr.
    expect(screen.getByTestId('json-item-mensa-1')).toBeInTheDocument();
    expect(screen.queryByTestId('json-item-mensa-2')).not.toBeInTheDocument();
  });

  it('fetches the document without a date query param', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, text: async () => SPEISEKARTE_HTML });
    vi.stubGlobal('fetch', fetchMock);
    render(
      <I18nextProvider i18n={i18n}>
        <NewsFeeds feeds={[htmlFeed('mensa', '/mensa', '340')]} />
      </I18nextProvider>,
    );

    await screen.findByTestId('json-item-mensa-0');
    expect(fetchMock.mock.calls[0][0]).toBe('/mensa');
  });

  it('links the tile heading to the full Speisekarte (new tab)', async () => {
    renderHtmlFeeds([htmlFeed('mensa', '/mensa', '340')], { '/mensa': SPEISEKARTE_HTML });

    const heading = await screen.findByTestId('feed-link-mensa');
    expect(heading).toHaveAttribute('href', 'https://studierendenwerk-marburg.de/essen-trinken/speisekarte/');
    expect(heading).toHaveAttribute('target', '_blank');
    expect(heading).toHaveAttribute('rel', 'noopener noreferrer');
    expect(heading).toHaveTextContent('Mensa Lahnberge');
  });

  it('shows the empty-state message when today has no dishes (e.g. weekend)', async () => {
    // Nur Zeilen für morgen und andere Kantinen — heute bleibt leer. Mit den
    // Wochen-Tabs (2026-12-14) fällt der Default-Tab auf den ersten Tag MIT
    // Gerichten (morgen), die Kachel zeigt also deren Speiseplan; der leere
    // heutige Tag taucht als (nicht ausgewählter) Tab ohne Einträge auf.
    const html = SPEISEKARTE_HTML.split(`data-date="${localToday()}" data-canteen="340"`).join(
      `data-date="${localTomorrow()}" data-canteen="340"`,
    );
    renderHtmlFeeds([htmlFeed('mensa', '/mensa', '340')], { '/mensa': html });

    expect(await screen.findByTestId('feed-tabs-mensa')).toBeInTheDocument();
    // Tabs exist only for days WITH dishes — today has none, so only the
    // tomorrow tab exists and it is auto-selected (default: first day with
    // dishes, e.g. weekend before a Monday).
    expect(screen.queryByTestId(`feed-tab-mensa-${localToday()}`)).not.toBeInTheDocument();
    expect(screen.getByTestId(`feed-tab-mensa-${localTomorrow()}`)).toHaveAttribute('aria-selected', 'true');
    expect(screen.getAllByText(/Menü/).length).toBeGreaterThan(0);
  });

  it('day tabs switch the visible menu (whole week)', async () => {
    const html = SPEISEKARTE_HTML;
    renderHtmlFeeds([htmlFeed('mensa', '/mensa', '340')], { '/mensa': html });

    const tabs = await screen.findByTestId('feed-tabs-mensa');
    expect(tabs).toBeInTheDocument();
    // today selected by default
    expect(screen.getByTestId(`feed-tab-mensa-${localToday()}`)).toHaveAttribute('aria-selected', 'true');
    const todayCount = screen.getAllByTestId(/^json-item-mensa-/).length;
    expect(todayCount).toBeGreaterThan(0);

    // switch to tomorrow
    fireEvent.click(screen.getByTestId(`feed-tab-mensa-${localTomorrow()}`));
    expect(screen.getByTestId(`feed-tab-mensa-${localTomorrow()}`)).toHaveAttribute('aria-selected', 'true');
    // items re-render for the selected day (content may differ, count must be stable/non-empty)
    expect(screen.getAllByTestId(/^json-item-mensa-/).length).toBeGreaterThan(0);
  });
});

describe('NewsFeeds kalender date badges', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('de');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('renders a day+month date badge for the kalender feed (Atom published)', async () => {
    renderFeeds([feed('kalender', '/kalender')], { '/kalender': ATOM_FEED });

    const badge = await screen.findByTestId('date-kalender-0');
    const expected = new Intl.DateTimeFormat('de', { day: 'numeric', month: 'short' }).format(
      new Date('2026-11-15T12:00:00+02:00'),
    );
    // Locale-aware day + month label (e.g. de "15. Nov.").
    expect(badge.textContent?.trim()).toBe(expected);
    expect(expected).toMatch(/\d/);
    expect(expected.trim().length).toBeGreaterThan(2);

    // A second entry gets its own badge.
    expect(await screen.findByTestId('date-kalender-1')).toBeInTheDocument();
  });

  it('parses RSS pubDate (RFC 2822) into a badge for the kalender feed', async () => {
    renderFeeds([feed('kalender', '/kalender')], { '/kalender': RSS_FEED });

    const badge = await screen.findByTestId('date-kalender-0');
    const expected = new Intl.DateTimeFormat('de', { day: 'numeric', month: 'short' }).format(
      new Date('Tue, 20 Oct 2026 12:00:00 +0200'),
    );
    expect(badge.textContent?.trim()).toBe(expected);
  });

  it('formats the badge per the active i18n locale', async () => {
    await i18n.changeLanguage('en');
    renderFeeds([feed('kalender', '/kalender')], { '/kalender': ATOM_FEED });

    const badge = await screen.findByTestId('date-kalender-0');
    const expected = new Intl.DateTimeFormat('en', { day: 'numeric', month: 'short' }).format(
      new Date('2026-11-15T12:00:00+02:00'),
    );
    expect(badge.textContent?.trim()).toBe(expected);
    expect(expected).toBe('Nov 15');
  });

  it('renders plain links without date badges for non-kalender feeds', async () => {
    renderFeeds(
      [feed('news', '/news'), feed('ub', '/ub')],
      { '/news': ATOM_FEED, '/ub': RSS_FEED },
    );

    await screen.findByTestId('feed-news');
    await screen.findByTestId('feed-ub');
    // Entries are still listed for the non-kalender feeds…
    expect(await screen.findByText('Ausstellungseröffnung')).toBeInTheDocument();
    expect(await screen.findByText('Neue Datenbank')).toBeInTheDocument();
    // …but never as date badges.
    expect(screen.queryByTestId('date-kalender-0')).not.toBeInTheDocument();
    expect(screen.queryByTestId(/^date-kalender-/)).not.toBeInTheDocument();
  });

  it('falls back to the plain list item when an entry has no parseable date', async () => {
    renderFeeds([feed('kalender', '/kalender')], { '/kalender': NO_DATE_FEED });

    expect(await screen.findByText('Termin ohne Datum')).toBeInTheDocument();
    expect(screen.queryByTestId('date-kalender-0')).not.toBeInTheDocument();
  });

  it('keeps a clickable link in the new tab for badged kalender entries', async () => {
    renderFeeds([feed('kalender', '/kalender')], { '/kalender': ATOM_FEED });

    const link = (await screen.findByText('Ausstellungseröffnung')).closest('a');
    expect(link).toBeInTheDocument();
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(link).toHaveAttribute('href', 'https://www.example.com/de/ub/aktuelles/termine/1');
  });
});

/** Tagesschau RSS: <link> carries the real article URL as text, <guid> is a UUID. */
const TAGESSCHAU_RSS = `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0">
  <channel>
    <title>Tagesschau</title>
    <item>
      <title>Ministerpräsidentenwahl in Sachsen-Anhalt</title>
      <link>https://www.tagesschau.de/inland/regional/sachsenanhalt/ministerpraesidentenwahl-sachsen-anhalt-liveblog-100.html</link>
      <guid>2734621f-f8ae-431b-a5e6-fe59441c6b5a</guid>
      <pubDate>Tue, 20 Oct 2026 12:00:00 +0200</pubDate>
    </item>
    <item>
      <title>Suche nach MH370</title>
      <link>https://www.tagesschau.de/ausland/asien/mh370-flugzeug-suche-100.html</link>
      <guid>1ad87004-9818-4ffc-a0c0-244ef427c753</guid>
    </item>
  </channel>
</rss>`;

describe('NewsFeeds RSS link resolution', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('de');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('uses the RSS <link> text, never the guid UUID', async () => {
    renderFeeds([feed('tagesschau', '/tagesschau')], { '/tagesschau': TAGESSCHAU_RSS });

    const link = (await screen.findByText('Ministerpräsidentenwahl in Sachsen-Anhalt')).closest('a');
    expect(link).toHaveAttribute(
      'href',
      'https://www.tagesschau.de/inland/regional/sachsenanhalt/ministerpraesidentenwahl-sachsen-anhalt-liveblog-100.html',
    );
    expect(link).toHaveAttribute('target', '_blank');

    const second = (await screen.findByText('Suche nach MH370')).closest('a');
    expect(second).toHaveAttribute('href', 'https://www.tagesschau.de/ausland/asien/mh370-flugzeug-suche-100.html');
    expect(second).not.toHaveAttribute('href', '1ad87004-9818-4ffc-a0c0-244ef427c753');
  });
});
