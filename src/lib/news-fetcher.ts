/**
 * Real News Fetcher - NO AI REQUIRED
 * 
 * Fetches real headlines from RSS feeds and news APIs.
 * This is the PRIMARY method for loading articles into the database.
 * 
 * Sources:
 * - RSS feeds from major news outlets
 * - NewsAPI (if user provides API key)
 * - Direct web scraping as fallback
 */

import { db } from './db';
import { getOutletInfo, getOutletBias, type OutletInfo } from './outlets';

// RSS Feed URLs by political leaning
const RSS_FEEDS = {
  left: [
    { url: 'https://rss.nytimes.com/services/xml/rss/nyt/Politics.xml', source: 'New York Times', domain: 'nytimes.com' },
    { url: 'https://feeds.washingtonpost.com/rss/politics', source: 'Washington Post', domain: 'washingtonpost.com' },
    { url: 'https://chaski.huffpost.com/us/auto/vertical/politics', source: 'HuffPost', domain: 'huffpost.com' },
    // MSNBC killed its RSS feeds after the MS NOW rebrand; CNN fills the slot
    { url: 'http://rss.cnn.com/rss/cnn_allpolitics.rss', source: 'CNN', domain: 'cnn.com' },
    { url: 'https://www.vox.com/rss/politics/index.xml', source: 'Vox', domain: 'vox.com' },
  ],
  center: [
    { url: 'https://feeds.npr.org/1004/rss.xml', source: 'NPR', domain: 'npr.org' },
    // AP and Reuters discontinued their public RSS feeds; The Hill and BBC fill the center slots
    { url: 'https://thehill.com/homenews/feed/', source: 'The Hill', domain: 'thehill.com' },
    { url: 'https://feeds.bbci.co.uk/news/world/rss.xml', source: 'BBC', domain: 'bbc.com' },
    { url: 'https://rss.politico.com/politics-news.xml', source: 'Politico', domain: 'politico.com' },
    { url: 'https://api.axios.com/feed/', source: 'Axios', domain: 'axios.com' },
  ],
  right: [
    { url: 'https://feeds.foxnews.com/foxnews/politics', source: 'Fox News', domain: 'foxnews.com' },
    { url: 'https://www.dailywire.com/feeds/rss.xml', source: 'Daily Wire', domain: 'dailywire.com' },
    { url: 'https://www.nationalreview.com/feed/', source: 'National Review', domain: 'nationalreview.com' },
    { url: 'https://www.washingtontimes.com/rss/headlines/news/politics/', source: 'Washington Times', domain: 'washingtontimes.com' },
    // Townhall's RSS endpoint no longer exists; The Blaze fills the slot
    { url: 'https://www.theblaze.com/feeds/feed.rss', source: 'The Blaze', domain: 'theblaze.com' },
  ],
};

export interface RawArticle {
  title: string;
  url: string;
  source: string;
  domain: string;
  publishedAt: Date;
  description?: string;
  content?: string;
}

export interface FetchedHeadlines {
  left: RawArticle[];
  center: RawArticle[];
  right: RawArticle[];
  total: number;
  fetchedAt: Date;
}

/**
 * Decode HTML entities in text
 */
function decodeHTMLEntities(text: string): string {
  const entities: Record<string, string> = {
    '&apos;': "'",
    '&#39;': "'",
    '&quot;': '"',
    '&amp;': '&',
    '&lt;': '<',
    '&gt;': '>',
    '&nbsp;': ' ',
    '&#x27;': "'",
    '&rsquo;': "'",
    '&lsquo;': "'",
    '&rdquo;': '"',
    '&ldquo;': '"',
    '&mdash;': '—',
    '&ndash;': '–',
    '&hellip;': '...',
  };
  
  let decoded = text;
  for (const [entity, char] of Object.entries(entities)) {
    decoded = decoded.split(entity).join(char);
  }
  
  // Decode numeric entities like &#39;
  decoded = decoded.replace(/&#(\d+);/g, (match, num) => {
    return String.fromCharCode(parseInt(num, 10));
  });
  
  // Decode hex entities like &#x27;
  decoded = decoded.replace(/&#x([0-9a-fA-F]+);/g, (match, hex) => {
    return String.fromCharCode(parseInt(hex, 16));
  });
  
  return decoded;
}

/**
 * Strip an optional CDATA wrapper from an element's text content
 */
function stripCDATA(text: string): string {
  const match = text.match(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/);
  return (match ? match[1] : text).trim();
}

/**
 * Parse RSS 2.0 (<item>) and Atom (<entry>) XML feeds
 */
function parseRSS(xml: string, feedInfo: { source: string; domain: string }): RawArticle[] {
  const articles: RawArticle[] = [];

  const pushArticle = (title: string, url: string, pubDate: Date, description: string) => {
    title = decodeHTMLEntities(title);
    description = decodeHTMLEntities(description);
    if (title && url) {
      articles.push({
        title: title.replace(/<[^>]*>/g, ''), // Strip HTML tags
        url,
        source: feedInfo.source,
        domain: feedInfo.domain,
        publishedAt: isNaN(pubDate.getTime()) ? new Date() : pubDate,
        description: description.replace(/<[^>]*>/g, ''),
      });
    }
  };

  try {
    // Simple XML parsing without external dependencies.
    // [\s\S]*? (not .*?) so values spanning multiple lines still match.
    const itemRegex = /<item[^>]*>([\s\S]*?)<\/item>/gi;
    let match;

    while ((match = itemRegex.exec(xml)) !== null) {
      const item = match[1];

      const titleMatch = item.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
      const linkMatch = item.match(/<link[^>]*>([\s\S]*?)<\/link>/i);
      const pubDateMatch = item.match(/<pubDate[^>]*>([\s\S]*?)<\/pubDate>/i);
      const descMatch = item.match(/<description[^>]*>([\s\S]*?)<\/description>/i);

      const title = titleMatch ? stripCDATA(titleMatch[1]) : '';
      const url = linkMatch ? stripCDATA(linkMatch[1]) : '';
      const pubDate = pubDateMatch ? new Date(stripCDATA(pubDateMatch[1])) : new Date();
      const description = descMatch ? stripCDATA(descMatch[1]) : '';

      pushArticle(title, url, pubDate, description);
    }

    // Atom fallback (e.g. Vox) — links live in <link href="..."/> attributes
    if (articles.length === 0) {
      const entryRegex = /<entry[^>]*>([\s\S]*?)<\/entry>/gi;

      while ((match = entryRegex.exec(xml)) !== null) {
        const entry = match[1];

        const titleMatch = entry.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
        const linkMatch = entry.match(/<link[^>]*rel=["']alternate["'][^>]*href=["']([^"']+)["']/i)
          || entry.match(/<link[^>]*href=["']([^"']+)["']/i);
        const dateMatch = entry.match(/<(?:published|updated)[^>]*>([\s\S]*?)<\/(?:published|updated)>/i);
        const summaryMatch = entry.match(/<summary[^>]*>([\s\S]*?)<\/summary>/i);

        const title = titleMatch ? stripCDATA(titleMatch[1]) : '';
        const url = linkMatch ? linkMatch[1].trim() : '';
        const pubDate = dateMatch ? new Date(stripCDATA(dateMatch[1])) : new Date();
        const description = summaryMatch ? stripCDATA(summaryMatch[1]) : '';

        pushArticle(title, url, pubDate, description);
      }
    }
  } catch (error) {
    console.error(`Error parsing RSS for ${feedInfo.source}:`, error);
  }

  return articles;
}

/**
 * Fetch a single RSS feed
 */
async function fetchRSSFeed(feedInfo: { url: string; source: string; domain: string }): Promise<RawArticle[]> {
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 20000); // 20s: WaPo's feed regularly takes ~10s to respond
    
    const response = await fetch(feedInfo.url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Political-Spectrum-App/2.0 (News Aggregator)',
        'Accept': 'application/rss+xml, application/xml, text/xml, */*',
      },
    });
    
    clearTimeout(timeoutId);
    
    if (!response.ok) {
      console.warn(`RSS fetch failed for ${feedInfo.source}: ${response.status}`);
      return [];
    }
    
    const xml = await response.text();
    return parseRSS(xml, feedInfo);
  } catch (error) {
    console.warn(`Error fetching RSS from ${feedInfo.source}:`, error instanceof Error ? error.message : 'Unknown error');
    return [];
  }
}

/**
 * Interleave feed results round-robin (first item of each outlet, then second, ...)
 * so every outlet is represented instead of the first feed filling every slot
 */
function interleaveFeeds(feedResults: RawArticle[][], limit: number): RawArticle[] {
  const out: RawArticle[] = [];
  for (let i = 0; out.length < limit; i++) {
    let added = false;
    for (const feed of feedResults) {
      if (i < feed.length && out.length < limit) {
        out.push(feed[i]);
        added = true;
      }
    }
    if (!added) break;
  }
  return out;
}

/**
 * Fetch headlines from all RSS feeds
 */
export async function fetchHeadlinesFromRSS(): Promise<FetchedHeadlines> {
  const results = await Promise.all([
    // Fetch left-leaning sources
    Promise.all(RSS_FEEDS.left.map(fetchRSSFeed)),
    // Fetch center sources
    Promise.all(RSS_FEEDS.center.map(fetchRSSFeed)),
    // Fetch right-leaning sources
    Promise.all(RSS_FEEDS.right.map(fetchRSSFeed)),
  ]);

  const left = interleaveFeeds(results[0], 10);
  const center = interleaveFeeds(results[1], 10);
  const right = interleaveFeeds(results[2], 10);
  
  return {
    left,
    center,
    right,
    total: left.length + center.length + right.length,
    fetchedAt: new Date(),
  };
}

/**
 * Store articles in database (ALWAYS happens regardless of AI)
 */
export async function storeArticlesInDatabase(articles: RawArticle[]): Promise<number> {
  let stored = 0;
  
  for (const article of articles) {
    try {
      // Check if article already exists
      const existing = await db.article.findFirst({
        where: {
          url: article.url,
        },
      });
      
      if (existing) {
        continue; // Skip duplicates
      }
      
      // Get outlet bias for initial categorization
      const outlet = getOutletInfo(article.domain);
      
      // Create article in database
      await db.article.create({
        data: {
          id: crypto.randomUUID(),
          title: article.title,
          url: article.url,
          source: article.source,
          publishedAt: article.publishedAt,
          category: 'Politics',
          spectrumScore: outlet?.biasScore || 0,
          popularityScore: 'Medium',
          aiProvider: 'RSS', // Indicates this was fetched, not AI-generated
          updatedAt: new Date(),
        },
      });
      
      stored++;
    } catch (error) {
      console.error(`Error storing article "${article.title}":`, error);
    }
  }
  
  return stored;
}

/**
 * Fetch and store headlines - MAIN ENTRY POINT
 * This is called by the headlines API
 */
export async function fetchAndStoreHeadlines(): Promise<{
  headlines: FetchedHeadlines;
  storedCount: number;
}> {
  // Fetch from RSS feeds
  const headlines = await fetchHeadlinesFromRSS();
  
  // Store ALL articles in database
  const allArticles = [...headlines.left, ...headlines.center, ...headlines.right];
  const storedCount = await storeArticlesInDatabase(allArticles);
  
  return {
    headlines,
    storedCount,
  };
}

/**
 * Get headlines formatted for frontend
 */
export async function getHeadlinesForFrontend(): Promise<{
  leftHeadlines: Array<{
    headline: string;
    source: string;
    url: string;
    emoji: string;
    publishedAt: string;
  }>;
  centerHeadlines: Array<{
    headline: string;
    source: string;
    url: string;
    emoji: string;
    publishedAt: string;
  }>;
  rightHeadlines: Array<{
    headline: string;
    source: string;
    url: string;
    emoji: string;
    publishedAt: string;
  }>;
  provider: string;
  model: string;
}> {
  try {
    // Try to fetch fresh headlines
    const { headlines } = await fetchAndStoreHeadlines();
    
    // Get emoji based on outlet bias
    const getEmoji = (domain: string): string => {
      const outlet = getOutletInfo(domain);
      const bias = outlet?.biasScore || 0;
      
      if (Math.abs(bias) >= 2) return '🔴'; // High bias
      if (Math.abs(bias) >= 1) return '🟠'; // Medium bias
      if (Math.abs(bias) >= 0.5) return '🟡'; // Low bias
      return '🟢'; // Center
    };
    
    return {
      leftHeadlines: headlines.left.slice(0, 4).map(a => ({
        headline: a.title,
        source: a.source,
        url: a.url,
        emoji: getEmoji(a.domain),
        publishedAt: a.publishedAt.toISOString(),
      })),
      centerHeadlines: headlines.center.slice(0, 4).map(a => ({
        headline: a.title,
        source: a.source,
        url: a.url,
        emoji: getEmoji(a.domain),
        publishedAt: a.publishedAt.toISOString(),
      })),
      rightHeadlines: headlines.right.slice(0, 4).map(a => ({
        headline: a.title,
        source: a.source,
        url: a.url,
        emoji: getEmoji(a.domain),
        publishedAt: a.publishedAt.toISOString(),
      })),
      provider: 'RSS Feeds',
      model: 'Real News Aggregator v2.0',
    };
  } catch (error) {
    console.error('Error fetching headlines:', error);
    
    // Return database cached articles as fallback
    const cachedArticles = await db.article.findMany({
      where: {
        leftWingSummary: { not: null },
      },
      orderBy: {
        publishedAt: 'desc',
      },
      take: 12,
    });
    
    const formatCached = (articles: typeof cachedArticles) => articles.map(a => ({
      headline: a.title,
      source: a.source,
      url: a.url,
      emoji: '📰',
      publishedAt: a.publishedAt.toISOString(),
    }));
    
    return {
      leftHeadlines: formatCached(cachedArticles.filter(a => (a.spectrumScore || 0) < -1).slice(0, 4)),
      centerHeadlines: formatCached(cachedArticles.filter(a => Math.abs(a.spectrumScore || 0) <= 1).slice(0, 4)),
      rightHeadlines: formatCached(cachedArticles.filter(a => (a.spectrumScore || 0) > 1).slice(0, 4)),
      provider: 'Database Cache',
      model: 'Cached Articles',
    };
  }
}

export default {
  fetchHeadlinesFromRSS,
  storeArticlesInDatabase,
  fetchAndStoreHeadlines,
  getHeadlinesForFrontend,
};
