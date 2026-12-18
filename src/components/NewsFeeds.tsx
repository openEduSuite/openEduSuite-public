import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { NewsFeed } from '../config';

interface FeedItem {
  title: string;
  href?: string;
  /** Parsed publication date (Atom published/updated, RSS pubDate). */
  date?: Date;
  /** JSON-tile extras (OpenMensa et al.): category + student price. */
  category?: string;
  price?: number;
}

interface FeedCardState {
  loading: boolean;
  error?: string;
  items: FeedItem[];
  /** html/mensa tiles: dishes keyed by day (YYYY-MM-DD) for the week tabs. */
  byDay?: Record<string, FeedItem[]>;
}

/** English-style month abbreviations used by the RFC 2822 date parser. */
const MONTHS: Record<string, number> = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

/** Named time zones common in RSS pubDate values (RFC 2822 §5). */
const TZ_ABBR: Record<string, string> = {
  utc: '+00:00', gmt: '+00:00', z: '+00:00',
  est: '-05:00', edt: '-04:00',
  cst: '-06:00', cdt: '-05:00',
  mst: '-07:00', mdt: '-06:00',
  pst: '-08:00', pdt: '-07:00',
};

/**
 * Parse a feed timestamp into a Date. Handles ISO 8601 (Atom published /
 * updated, RSS <dc:date>) as well as RFC 2822 (RSS pubDate, e.g.
 * "Tue, 20 Oct 2026 09:00:00 +0200"). Returns undefined for unparseable
 * input so callers can fall back to the plain list rendering.
 */
function parseDate(value: string | undefined | null): Date | undefined {
  const s = value?.trim();
  if (!s) return undefined;

  // ISO 8601 (also accepts RFC 3339 timestamps from Atom).
  const iso = new Date(s);
  if (!Number.isNaN(iso.getTime())) return iso;

  // RFC 2822, e.g. "Tue, 20 Oct 2026 09:00:00 +0200" or "20 Oct 26 09:00 GMT".
  const m = s.match(
    /^(?:\w{3},\s*)?(\d{1,2})\s+(\w{3})\s+(\d{2,4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(Z|[+-]\d{4}|[A-Za-z]{1,3}))?$/,
  );
  if (!m) return undefined;
  const [, day, mon, year, hh, min, sec, tz] = m;
  const month = MONTHS[mon.toLowerCase()];
  if (month === undefined) return undefined;
  const yy = year.length === 2 ? 2000 + Number(year) : Number(year);
  const tzOff = tz
    ? (TZ_ABBR[tz.toLowerCase()] ?? (tz[0] === '+' || tz[0] === '-' ? `${tz.slice(0, 3)}:${tz.slice(3)}` : '+00:00'))
    : '+00:00';
  const isoStr = `${String(yy).padStart(4, '0')}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}T${String(hh).padStart(2, '0')}:${min}${sec ? `:${sec}` : ':00'}${tzOff}`;
  const d = new Date(isoStr);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

/** Compact locale-aware "day + month" label, e.g. de "14. Nov.", en "Nov 14". */
function formatDate(date: Date, locale: string): string {
  return new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short' }).format(date);
}

/** Read the publication timestamp from an Atom entry or RSS item. */
function entryDate(e: Element): Date | undefined {
  const raw =
    e.getElementsByTagName('published')[0]?.textContent?.trim()
    ?? e.getElementsByTagName('updated')[0]?.textContent?.trim()
    ?? e.getElementsByTagName('pubDate')[0]?.textContent?.trim()
    ?? e.getElementsByTagNameNS('*', 'date')[0]?.textContent?.trim()
    ?? undefined;
  return parseDate(raw);
}

/** Local (wall-clock) YYYY-MM-DD for per-day data sources (OpenMensa). */
function localToday(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Resolve a dotted path (e.g. "prices.students") in an arbitrary JSON object. */
function jsonPath(obj: unknown, path?: string): unknown {
  if (!path) return undefined;
  return path.split('.').reduce<unknown>((acc, k) => {
    if (acc == null || typeof acc !== 'object') return undefined;
    return (acc as Record<string, unknown>)[k];
  }, obj);
}

/** Map a JSON-array payload (OpenMensa shape) through the feed's fields. */
function parseJsonFeed(data: unknown, feed: NewsFeed): FeedItem[] {
  if (!Array.isArray(data)) return [];
  const fields = feed.fields ?? {};
  const max = feed.max ?? 6;
  return data
    .slice(0, max)
    .map((item) => {
      const category = String(jsonPath(item, fields.category ?? 'category') ?? '');
      const price = Number(jsonPath(item, fields.price ?? 'price'));
      const hrefRaw = fields.href ? String(jsonPath(item, fields.href) ?? '') : '';
      return {
        title: String(jsonPath(item, fields.name ?? 'name') ?? ''),
        category: category || undefined,
        price: Number.isFinite(price) && price > 0 ? price : undefined,
        href: hrefRaw || undefined,
      };
    })
    .filter((i) => i.title.length > 0);
}

/** Parse a German menu price, e.g. "4,65 €" or "4.65" -> 4.65. */
function parsePriceText(value: string | undefined | null): number | undefined {
  const m = value?.replace(/\s|€/g, '').match(/(\d+)[.,](\d{1,2})/);
  if (!m) return undefined;
  const price = Number(`${m[1]}.${m[2]}`);
  return Number.isFinite(price) && price > 0 ? price : undefined;
}

/**
 * Extract the canteen menu for one canteen from the Studierendenwerk Marburg
 * Speisekarte page (neosmart WordPress theme): every dish is a
 * `<tr data-canteen="…" data-date="YYYY-MM-DD">` row whose cells carry
 * `.neo-menu-single-title` (dish incl. allergen abbreviations),
 * `.neo-menu-single-type` (category, e.g. "Menü 1") and
 * `.neo-menu-single-price` (e.g. "4,65 €"). The whole current + next week is
 * served in one document; rows for other canteens never match the selector.
 * Returns items keyed by day (YYYY-MM-DD) so the tile can render day tabs
 * (2026-12-14: "Mensa-Tiles sollen Tabs für die ganze Woche haben") instead
 * of only today's dishes. Days with no dishes are absent from the map.
 */
function parseHtmlFeed(html: string, feed: NewsFeed): Record<string, FeedItem[]> {
  if (!feed.canteen) return {};
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const href = feed.fields?.href || undefined;
  const perDay = doc.querySelectorAll(
    `tr[data-canteen="${CSS.escape(feed.canteen)}"]`,
  );
  const byDay: Record<string, FeedItem[]> = {};
  for (const row of Array.from(perDay)) {
    const date = row.getAttribute('data-date');
    if (!date) continue;
    // Dish titles embed allergen codes as "(<abbr>16</abbr>, …)" — plain
    // digit/comma parentheticals. Strip those (keep word parens like
    // "(vegan)") and collapse the separator whitespace afterwards.
    const title = (row.querySelector('.neo-menu-single-title')?.textContent ?? '')
      .replace(/\s*\(\s*[\d,\s]*\)/g, '')
      .replace(/\s+/g, ' ')
      .replace(/\s+,/g, ',')
      .trim();
    if (!title) continue;
    const category = row.querySelector('.neo-menu-single-type')?.textContent?.trim();
    const price = parsePriceText(row.querySelector('.neo-menu-single-price')?.textContent);
    (byDay[date] ??= []).push({ title, category: category || undefined, price, href });
  }
  // Cap per day (feed.max), preserving document order within a day.
  const max = feed.max ?? 6;
  for (const d of Object.keys(byDay)) byDay[d] = byDay[d].slice(0, max);
  return byDay;
}

/** Locale-aware Euro price, e.g. de "4,65 €", en "€4.65". */
function formatPrice(price: number, locale: string): string {
  return new Intl.NumberFormat(locale, { style: 'currency', currency: 'EUR' }).format(price);
}

/** Parse an Atom feed (or RSS) document into entries. */
function parseFeed(xml: string, feed: NewsFeed): FeedItem[] {
  const max = feed.max ?? 6;
  const doc = new DOMParser().parseFromString(xml, 'text/xml');
  const entries = doc.querySelectorAll('entry, item');
  return Array.from(entries)
    .slice(0, max)
    .map((e) => {
      const title = e.querySelector('title')?.textContent?.trim() ?? '';
      // Atom <link href="…"> carries the URL as an attribute; RSS <link>
      // carries it as text. The RSS <guid> is a UUID (tagesschau.de), so it
      // must be the last resort, not the href.
      const link =
        e.getAttribute('href')
        ?? e.querySelector('link[href]')?.getAttribute('href')
        ?? e.querySelector('link')?.textContent?.trim()
        ?? e.querySelector('guid')?.textContent?.trim()
        ?? undefined;
      return { title, href: link, date: entryDate(e) };
    })
    .filter((i) => i.title.length > 0);
}

export default function NewsFeeds({ feeds }: { feeds: NewsFeed[] }) {
  const { t, i18n } = useTranslation();
  const [state, setState] = useState<Record<string, FeedCardState>>({});
  // Selected day per feed id (mensa week tabs). Lives at the TOP level so
  // the per-feed render loop stays hook-free (no useState inside .map()).
  const [selDays, setSelDays] = useState<Record<string, string | undefined>>({});
  const setSelDay = (feedId: string, day: string) =>
    setSelDays((s) => ({ ...s, [feedId]: day }));

  useEffect(() => {
    let cancelled = false;
    for (const feed of feeds) {
      setState((s) => ({ ...s, [feed.id]: { loading: true, items: [] } }));
      // Per-day json sources (OpenMensa) get the client's local date as a query
      // param; nginx forwards it to the upstream (e.g. /days/$arg_date/meals).
      // html sources carry the whole week in one document — no date param.
      const url =
        feed.type === 'json'
          ? `${feed.path}?${feed.dateParam ?? 'date'}=${localToday()}`
          : feed.path;
      fetch(url, { cache: 'no-store' })
        .then((r) => {
          if (!r.ok) return Promise.reject(new Error(`${r.status}`));
          return feed.type === 'json' ? r.json() : r.text();
        })
        .then((data) => {
          if (cancelled) return;
          const items =
            feed.type === 'json'
              ? parseJsonFeed(data, feed)
              : undefined;
          if (feed.type === 'html') {
            const byDay = parseHtmlFeed(String(data), feed);
            setState((s) => ({
              ...s,
              [feed.id]: { loading: false, items: byDay[localToday()] ?? [], byDay },
            }));
          } else {
            setState((s) => ({ ...s, [feed.id]: { loading: false, items: items ?? parseFeed(String(data), feed) } }));
          }
        })
        .catch((err) => {
          if (!cancelled) setState((s) => ({ ...s, [feed.id]: { loading: false, error: String(err.message ?? err).slice(0, 80), items: [] } }));
        });
    }
    return () => {
      cancelled = true;
    };
  }, [feeds]);

  return (
    <div className="contents">
      {feeds.map((feed) => {
        const st = state[feed.id] ?? { loading: true, items: [] };
        // List tiles (json: OpenMensa et al., html: Studierendenwerk
        // Speisekarte) share one renderer: category above, title, price right.
        const isListTile = feed.type === 'json' || feed.type === 'html';
        // Mensa tiles (html): whole week in one document → day tabs.
        const isWeekTile = feed.type === 'html';
        const days = Object.keys(st.byDay ?? {}).sort();
        const today = localToday();
        // Selected day: the one whose tab was clicked; default = today if it
        // has dishes, else the first day with dishes (weekend: often only
        // next Monday exists), else none (empty tile body).
        const selDay = selDays[feed.id];
        const activeDay =
          selDay && days.includes(selDay)
            ? selDay
            : days.includes(today)
              ? today
              : days[0];
        const activeItems = (isWeekTile && activeDay ? st.byDay?.[activeDay] : undefined) ?? [];
        return (
          <section
            key={feed.id}
            className="bg-white dark:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-700 shadow-sm p-4 h-full flex flex-col min-w-0"
            data-testid={`feed-${feed.id}`}
          >
            <h3 className="text-sm font-semibold text-gray-800 dark:text-gray-200 mb-3">
              {feed.link ? (
                <a
                  href={feed.link}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="hover:underline"
                  data-testid={`feed-link-${feed.id}`}
                >
                  {t(feed.title)}
                </a>
              ) : (
                t(feed.title)
              )}
            </h3>
            {st.loading && <p className="text-sm text-gray-400 dark:text-gray-500">{t('ui.newsLoading')}</p>}
            {!st.loading && st.error && <p className="text-sm text-amber-600 dark:text-amber-400">{t('ui.newsUnavailable')}</p>}
            {!st.loading && !st.error && isListTile && (
              <>
                {/* Mensa day tabs (whole week): one button per day with dishes.
                    Label = locale weekday short ("Mo", "Mon", …) + day of month;
                    today is highlighted separately via a dot marker. */}
                {isWeekTile && days.length > 0 && (
                  <div
                    role="tablist"
                    data-testid={`feed-tabs-${feed.id}`}
                    className="flex flex-wrap gap-1 mb-3"
                  >
                    {days.map((d) => {
                      const dt = parseDate(d);
                      const wd = dt
                        ? new Intl.DateTimeFormat(i18n.language, { weekday: 'short' }).format(dt)
                        : d.slice(8);
                      const dom = dt ? new Intl.DateTimeFormat(i18n.language, { day: 'numeric' }).format(dt) : d.slice(8);
                      const active = d === activeDay;
                      return (
                        <button
                          key={d}
                          type="button"
                          role="tab"
                          aria-selected={active}
                          data-testid={`feed-tab-${feed.id}-${d}`}
                          onClick={() => setSelDay(feed.id, d)}
                          className={`px-2 py-1 rounded-md text-xs font-medium transition-colors ${
                            active
                              ? 'bg-blue-600 text-white'
                              : 'bg-gray-100 dark:bg-gray-700 text-gray-600 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-gray-600'
                          }`}
                        >
                          {wd} {dom}
                          {d === today && <span className="ml-1 inline-block h-1.5 w-1.5 rounded-full bg-green-500" aria-hidden="true" />}
                        </button>
                      );
                    })}
                  </div>
                )}
                <ul className="space-y-2 flex-1">
                  {(isWeekTile ? activeItems : st.items).map((it, i) => (
                  <li
                    key={`${feed.id}-${i}`}
                    data-testid={`json-item-${feed.id}-${i}`}
                    className="flex items-baseline justify-between gap-2 text-sm leading-snug"
                  >
                    <span className="min-w-0">
                      {it.category && (
                        <span className="block text-xs text-gray-500 dark:text-gray-400">{it.category}</span>
                      )}
                      <span className="block text-gray-800 dark:text-gray-200">{it.title}</span>
                    </span>
                  {it.price != null && (
                      <span className="shrink-0 text-xs font-semibold text-gray-600 dark:text-gray-300 whitespace-nowrap">
                        {formatPrice(it.price, i18n.language)}
                      </span>
                    )}
                  </li>
                ))}
                {(isWeekTile ? activeItems : st.items).length === 0 && (
                  <li className="text-sm text-gray-400 dark:text-gray-500">{t('ui.newsEmpty')}</li>
                )}
              </ul>
              </>
            )}
            {!st.loading && !st.error && !isListTile && (
              <ul className="space-y-2 flex-1">
                {st.items.map((it, i) => {
                  const badge =
                    feed.id === 'kalender' && it.date ? (
                      <span
                        data-testid={`date-kalender-${i}`}
                        className="inline-flex items-center justify-center shrink-0 h-9 w-14 rounded-md bg-blue-100 dark:bg-blue-900/40 text-blue-800 dark:text-blue-200 text-xs font-semibold leading-tight"
                      >
                        {formatDate(it.date, i18n.language)}
                      </span>
                    ) : null;
                  return (
                    <li key={`${feed.id}-${i}`} className="text-sm leading-snug">
                      {it.href ? (
                        <a
                          href={it.href}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="flex items-start gap-2 text-blue-700 dark:text-blue-400 hover:underline"
                        >
                          {badge}
                          <span>{it.title}</span>
                        </a>
                      ) : (
                        <span className="flex items-start gap-2 text-gray-700 dark:text-gray-300">
                          {badge}
                          <span>{it.title}</span>
                        </span>
                      )}
                    </li>
                  );
                })}
                {st.items.length === 0 && <li className="text-sm text-gray-400 dark:text-gray-500">{t('ui.newsEmpty')}</li>}
              </ul>
            )}
          </section>
        );
      })}
    </div>
  );
}
