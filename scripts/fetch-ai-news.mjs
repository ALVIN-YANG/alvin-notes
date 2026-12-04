/**
 * AI News 自动化脚本 v2
 *
 * 三个数据模块：
 *   1. RSS Feeds     — 行业动态 + 技术博客
 *   2. GitHub Trending — 社区热门 AI 项目（HTML 抓取）
 *   3. Release Watch  — 可配置的项目版本追踪（GitHub API）
 *
 * 用法：
 *   node scripts/fetch-ai-news.mjs --daily [--force]
 *   node scripts/fetch-ai-news.mjs --weekly [--force]
 *
 * 环境变量：
 *   DEEPSEEK_API_KEY  — 周报主生成通道
 *   DEEPSEEK_BASE_URL — 可选（默认 https://api.deepseek.com）
 *   DEEPSEEK_MODEL    — 可选（默认 deepseek-v4-flash）
 *   OPENAI_API_KEY     — OpenAI 兼容备用生成通道
 *   OPENAI_BASE_URL    — 备用 API 地址（默认 https://api.openai.com/v1）
 *   OPENAI_MODEL       — 备用模型（默认 gpt-4o-mini）
 *   AZURE_TRANSLATOR_KEY      — 无 LLM 时用于翻译周报候选条目
 *   AZURE_TRANSLATOR_REGION   — Translator 资源区域（按 Azure 资源填写）
 *   AZURE_TRANSLATOR_ENDPOINT — 可选（默认官方全局端点）
 *   GITHUB_TOKEN       — 可选（提升 GitHub API 速率限制）
 */

import { writeFileSync, readFileSync, readdirSync, existsSync, mkdirSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DOCS_DIR = 'src/content/docs/ai-news';
const DAILY_CACHE_DIR = 'src/data/ai-news-daily';

// ─────────────────────────────────────────────
// 通用工具
// ─────────────────────────────────────────────

function getGeneratedAt() {
  const now = new Date();
  return {
    iso: now.toISOString(),
    cn: now.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }),
  };
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 15000, retries = 1) {
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const res = await fetch(url, {
        ...options,
        headers: { 'User-Agent': 'YLQ-Box-AI-News/2.0', ...options.headers },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      return res;
    } catch (err) {
      lastError = err;
      if (attempt < retries) await new Promise(resolve => setTimeout(resolve, 300 * (attempt + 1)));
    }
  }
  throw lastError;
}

// ─────────────────────────────────────────────
// 模块 1: RSS Feeds
// ─────────────────────────────────────────────

const RSS_FEEDS = [
  { name: 'OpenAI 官方', type: '一手', priority: 1, url: 'https://openai.com/news/rss.xml' },
  { name: 'Google DeepMind 官方', type: '一手', priority: 1, url: 'https://deepmind.google/blog/rss.xml' },
  { name: 'Google AI 官方', type: '一手', priority: 1, url: 'https://blog.google/technology/ai/rss/' },
  { name: 'Hugging Face Blog', type: '一手', priority: 1, url: 'https://huggingface.co/blog/feed.xml' },
  { name: 'Databricks Blog', type: '一手', priority: 1, url: 'https://www.databricks.com/feed' },
  { name: 'Cloudflare Blog', type: '一手', priority: 1, url: 'https://blog.cloudflare.com/rss/', filterAI: true },
  { name: 'Cursor Changelog', type: '一手', priority: 1, url: 'https://cursor.com/changelog/rss.xml' },
  { name: 'Simon Willison', type: '开发者', priority: 2, url: 'https://simonwillison.net/atom/everything/', filterAI: true },
  { name: 'Hacker News AI', type: '社区', priority: 3, url: 'https://hnrss.org/newest?q=AI+OR+LLM+OR+GPT+OR+Claude+OR+agent&points=50&count=20' },
  { name: 'The Decoder', type: '资讯', priority: 3, url: 'https://the-decoder.com/feed/' },
  { name: 'TechCrunch AI', type: '资讯', priority: 3, url: 'https://techcrunch.com/category/artificial-intelligence/feed/' },
  { name: 'IT之家', type: '资讯', priority: 3, url: 'https://www.ithome.com/rss/', filterAI: true },
  { name: 'InfoQ AI/ML', type: '资讯', priority: 3, url: 'https://feed.infoq.com/ai-ml-data-eng/' },
];

const AI_NEWS_KEYWORDS = /\b(ai|llm|gpt|claude|gemini|agent|rag|embedding|transformer|diffusion|neural|inference|fine.?tun|langchain|llama|openai|anthropic|hugging.?face|vector.?db|machine.?learn|deep.?learn|nlp|computer.?vision|generative|prompt|copilot|model|chatbot|openclaw|sandbox|skill|mcp)\b|人工智能|大模型|智能体|生成式|机器学习|深度学习|模型发布|模型训练|推理服务|多模态|提示词|上下文协议|编码助手/i;

function extractPublishedAt(block) {
  return (block.match(/<pubDate[^>]*>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/pubDate>/i)?.[1]
    || block.match(/<dc:date[^>]*>([\s\S]*?)<\/dc:date>/i)?.[1]
    || block.match(/<published[^>]*>([\s\S]*?)<\/published>/i)?.[1]
    || block.match(/<updated[^>]*>([\s\S]*?)<\/updated>/i)?.[1]
    || '').trim();
}

function cleanFeedText(value, maxLength) {
  const cleaned = value
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;|&#39;/gi, "'")
    .replace(/&amp;/gi, '&')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&mdash;|&ndash;/gi, '，')
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/\s+/g, ' ')
    .trim();
  return typeof maxLength === 'number' ? cleaned.slice(0, maxLength) : cleaned;
}

function isRecentFeedItem(item, maxAgeHours = 72) {
  if (!item.publishedAt) return true;
  const publishedAt = new Date(item.publishedAt);
  if (Number.isNaN(publishedAt.getTime())) return true;
  return publishedAt >= new Date(Date.now() - maxAgeHours * 60 * 60 * 1000);
}

function normalizeNewsUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    [...url.searchParams.keys()].forEach(key => {
      if (/^(utm_|ref$|source$|campaign$)/i.test(key)) url.searchParams.delete(key);
    });
    url.hash = '';
    return url.toString().replace(/\/$/, '');
  } catch {
    return rawUrl.trim().replace(/\/$/, '');
  }
}

function normalizeNewsTitle(title) {
  return title.toLowerCase().replace(/&[^;]+;/g, ' ').replace(/[^a-z0-9\u3400-\u9fff]+/g, ' ').trim();
}

function dedupeAndRankNews(items) {
  const seenUrls = new Set();
  const seenTitles = new Set();
  return items
    .sort((a, b) => a.priority - b.priority || String(b.publishedAt).localeCompare(String(a.publishedAt)))
    .filter(item => {
      const urlKey = normalizeNewsUrl(item.link);
      const titleKey = normalizeNewsTitle(item.title);
      if ((!urlKey && !titleKey) || (urlKey && seenUrls.has(urlKey)) || (titleKey && seenTitles.has(titleKey))) return false;
      if (urlKey) seenUrls.add(urlKey);
      if (titleKey) seenTitles.add(titleKey);
      return true;
    });
}

function parseRSSItems(xml) {
  const items = [];
  // RSS <item> format
  const itemRegex = /<item>([\s\S]*?)<\/item>/gi;
  let match;
  while ((match = itemRegex.exec(xml)) !== null) {
    const block = match[1];
    const title = cleanFeedText(block.match(/<title><!\[CDATA\[(.*?)\]\]>/)?.[1]
      || block.match(/<title>(.*?)<\/title>/)?.[1] || '');
    const link = cleanFeedText(block.match(/<link>(.*?)<\/link>/)?.[1] || '');
    const desc = cleanFeedText(block.match(/<description><!\[CDATA\[([\s\S]*?)\]\]>/)?.[1]
      || block.match(/<description>([\s\S]*?)<\/description>/)?.[1] || '', 300);
    if (title) items.push({ title, link, description: desc, publishedAt: extractPublishedAt(block) });
  }
  // Atom <entry> format (for Simon Willison, HuggingFace)
  const entryRegex = /<entry>([\s\S]*?)<\/entry>/gi;
  while ((match = entryRegex.exec(xml)) !== null) {
    const block = match[1];
    const title = cleanFeedText(block.match(/<title[^>]*>(.*?)<\/title>/)?.[1] || '');
    const link = (block.match(/<link[^>]*href="([^"]*)"[^>]*\/?>/) || block.match(/<link>(.*?)<\/link>/))?.[1] || '';
    const summary = cleanFeedText(block.match(/<summary[^>]*>([\s\S]*?)<\/summary>/)?.[1]
      || block.match(/<content[^>]*>([\s\S]*?)<\/content>/)?.[1] || '', 300);
    if (title) items.push({ title, link: cleanFeedText(link), description: summary, publishedAt: extractPublishedAt(block) });
  }
  return items;
}

async function fetchRSSNews() {
  console.log('\n── RSS Feeds ──');
  const results = await Promise.all(RSS_FEEDS.map(async feed => {
    try {
      const res = await fetchWithTimeout(feed.url);
      const xml = await res.text();
      const items = parseRSSItems(xml)
        .filter(item => isRecentFeedItem(item))
        .filter(item => !feed.filterAI || AI_NEWS_KEYWORDS.test(`${item.title} ${item.description}`))
        .slice(0, 8)
        .map(item => ({ ...item, source: feed.name, sourceType: feed.type, priority: feed.priority }));
      console.log(`  ✓ ${feed.name}: ${items.length} items`);
      return items;
    } catch (err) {
      console.warn(`  ✗ ${feed.name}: ${err.message}`);
      return [];
    }
  }));
  return dedupeAndRankNews(results.flat());
}

async function checkNewsSources() {
  const items = await fetchRSSNews();
  if (items.length === 0) throw new Error('所有 RSS 消息源均未返回近 72 小时内容');

  const typeCounts = items.reduce((counts, item) => {
    counts[item.sourceType] = (counts[item.sourceType] || 0) + 1;
    return counts;
  }, {});
  const summary = Object.entries(typeCounts).map(([type, count]) => `${type} ${count}`).join('，');
  console.log(`\n✅ RSS 消息源检查通过，共 ${items.length} 条去重内容（${summary}）`);
}

// ─────────────────────────────────────────────
// 模块 2: Trendshift（替代 GitHub Trending，评分更一致）
// https://trendshift.io/
// ─────────────────────────────────────────────

function parseTrendshiftData(html) {
  const pushes = html.match(/self\.__next_f\.push\(\[1,"([\s\S]*?)"\]\)/g) || [];
  let combined = '';
  pushes.forEach(p => {
    const inner = p.match(/self\.__next_f\.push\(\[1,"([\s\S]*?)"\]\)/)?.[1] || '';
    combined += inner;
  });
  combined = combined.replace(/\\"/g, '"').replace(/\\n/g, '\n');

  const repoRegex = /\{"id":\d+,"date":"[^"]+","rank":(\d+),"score":(\d+),"full_name":"([^"]+)","language":"[^"]*","repository_id":\d+,"repository_stars":(\d+),"repository_forks":(\d+),"repository_language":"([^"]*)","repository_description":"([^"]*)"/g;
  const repos = [];
  let match;
  while ((match = repoRegex.exec(combined)) !== null) {
    repos.push({
      rank: parseInt(match[1]),
      score: parseInt(match[2]),
      fullName: match[3],
      totalStars: parseInt(match[4]),
      forks: parseInt(match[5]),
      language: match[6],
      description: match[7],
    });
  }
  return repos;
}

function filterAIRepos(repos) {
  return repos.filter(r => {
    const text = `${r.fullName} ${r.description}`.toLowerCase();
    return AI_NEWS_KEYWORDS.test(text);
  });
}

async function fetchTrending() {
  console.log('\n── Trendshift ──');
  try {
    const res = await fetchWithTimeout('https://trendshift.io/', {
      headers: { Accept: 'text/html' },
    }, 15000);
    const html = await res.text();
    const allRepos = parseTrendshiftData(html);
    const aiRepos = filterAIRepos(allRepos);
    const top = aiRepos.slice(0, 8);
    console.log(`  ✓ Total: ${allRepos.length}, AI-related: ${aiRepos.length}, using top ${top.length}`);
    return top;
  } catch (err) {
    console.warn(`  ✗ Trendshift: ${err.message}`);
    return [];
  }
}

// ─────────────────────────────────────────────
// 模块 3: Release Watchlist
// ─────────────────────────────────────────────

function loadWatchlist(filename) {
  const configPath = join(__dirname, filename);
  if (!existsSync(configPath)) {
    console.warn(`  ⚠ ${filename} not found`);
    return [];
  }
  return JSON.parse(readFileSync(configPath, 'utf-8'));
}

async function fetchReleasesFromList(repos) {
  const ghToken = process.env.GITHUB_TOKEN;
  const headers = { Accept: 'application/vnd.github+json' };
  if (ghToken) headers.Authorization = `Bearer ${ghToken}`;

  const cutoff = new Date(Date.now() - 48 * 60 * 60 * 1000);
  const releases = await Promise.all(repos.map(async ({ repo, alias }) => {
    try {
      const res = await fetchWithTimeout(
        `https://api.github.com/repos/${repo}/releases?per_page=3`,
        { headers },
        10000
      );
      const data = await res.json();
      const recent = data.filter(r => !r.draft && new Date(r.published_at) > cutoff);

      if (recent.length > 0) {
        const latest = recent[0];
        const body = (latest.body || '').replace(/<!--[\s\S]*?(?:-->|$)/g, '').trim().slice(0, 500);
        const release = {
          alias,
          repo,
          tag: latest.tag_name,
          name: latest.name || latest.tag_name,
          url: latest.html_url,
          publishedAt: latest.published_at,
          body,
        };
        console.log(`  ✓ ${alias}: ${latest.tag_name} (${latest.published_at})`);
        return release;
      } else {
        console.log(`  · ${alias}: no recent release`);
      }
    } catch (err) {
      console.warn(`  ✗ ${alias}: ${err.message}`);
    }
    return null;
  }));

  return releases.filter(Boolean);
}

async function fetchRecentReleases() {
  console.log('\n── Release Watchlist ──');
  const repos = loadWatchlist('watched-repos.json');
  return fetchReleasesFromList(repos);
}

async function fetchDevtoolsReleases() {
  console.log('\n── Devtools Watchlist ──');
  const repos = loadWatchlist('watched-devtools.json');
  return fetchReleasesFromList(repos);
}

// ─────────────────────────────────────────────
// LLM 调用
// ─────────────────────────────────────────────

function getLLMProviders() {
  const providers = [];
  if (process.env.DEEPSEEK_API_KEY) {
    providers.push({
      name: 'DeepSeek',
      apiKey: process.env.DEEPSEEK_API_KEY,
      baseUrl: (process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com').replace(/\/+$/, ''),
      model: process.env.DEEPSEEK_MODEL || 'deepseek-v4-flash',
      supportsThinking: true,
    });
  }
  if (process.env.OPENAI_API_KEY) {
    providers.push({
      name: 'OpenAI-compatible',
      apiKey: process.env.OPENAI_API_KEY,
      baseUrl: (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, ''),
      model: process.env.OPENAI_MODEL || 'gpt-4o-mini',
      supportsThinking: false,
    });
  }
  return providers;
}

async function callLLMProvider(provider, systemPrompt, userContent, options) {
  const {
    thinking = 'disabled',
    maxTokens = 6000,
    timeoutMs = 120000,
  } = options;

  const requestBody = {
    model: provider.model,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userContent },
    ],
    max_tokens: maxTokens,
  };

  if (provider.supportsThinking) requestBody.thinking = { type: thinking };
  if (thinking === 'disabled') requestBody.temperature = 0.2;

  try {
    const res = await fetch(`${provider.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${provider.apiKey}`,
      },
      body: JSON.stringify(requestBody),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) {
      const requestId = res.headers.get('x-request-id');
      const requestHint = requestId ? `，request-id ${requestId}` : '';
      const errorText = (await res.text()).replace(/\s+/g, ' ').slice(0, 500);
      const errorHint = errorText ? `，${errorText}` : '';
      console.warn(`⚠ ${provider.name} API ${res.status} ${res.statusText}${requestHint}${errorHint}`);
      return null;
    }

    const data = await res.json();
    const choice = data?.choices?.[0];
    const content = choice?.message?.content?.trim();
    if (!content) {
      const finishReason = choice?.finish_reason || 'unknown';
      const completionTokens = data?.usage?.completion_tokens ?? 'unknown';
      console.warn(`⚠ ${provider.name} 返回空正文，finish_reason ${finishReason}，completion_tokens ${completionTokens}`);
      return null;
    }
    console.log(`  ✓ ${provider.name} · ${provider.model}`);
    return content;
  } catch (err) {
    console.warn(`⚠ ${provider.name} 调用异常：${err.message}`);
    return null;
  }
}

async function callLLM(systemPrompt, userContent, options = {}) {
  const providers = getLLMProviders();
  if (providers.length === 0) {
    console.warn('⚠ 未设置 DEEPSEEK_API_KEY 或 OPENAI_API_KEY，跳过 LLM 总结');
    return null;
  }

  for (const provider of providers) {
    const content = await callLLMProvider(provider, systemPrompt, userContent, options);
    if (content) return content;
    console.warn(`  ↳ ${provider.name} 不可用，尝试下一生成通道`);
  }
  return null;
}

function getAzureTranslatorConfig() {
  if (!process.env.AZURE_TRANSLATOR_KEY) return null;
  return {
    key: process.env.AZURE_TRANSLATOR_KEY,
    region: process.env.AZURE_TRANSLATOR_REGION || '',
    endpoint: (process.env.AZURE_TRANSLATOR_ENDPOINT || 'https://api.cognitive.microsofttranslator.com').replace(/\/+$/, ''),
  };
}

function needsChineseTranslation(text) {
  const latinCount = (text.match(/[A-Za-z]/g) || []).length;
  const cjkCount = (text.match(/[\u3400-\u9fff]/g) || []).length;
  return latinCount >= 8 && (cjkCount === 0 || latinCount > cjkCount * 3);
}

function createTranslationBatches(texts, maxCharacters = 40000, maxItems = 100) {
  const batches = [];
  let current = [];
  let characterCount = 0;

  texts.forEach((text, index) => {
    if (current.length > 0 && (current.length >= maxItems || characterCount + text.length > maxCharacters)) {
      batches.push(current);
      current = [];
      characterCount = 0;
    }
    current.push({ index, text });
    characterCount += text.length;
  });
  if (current.length > 0) batches.push(current);
  return batches;
}

async function translateTextsWithAzure(texts, targetLanguage = 'zh-Hans') {
  const config = getAzureTranslatorConfig();
  if (!config) return null;

  const output = [...texts];
  const pending = texts
    .map((text, index) => ({ index, text: String(text || '').trim() }))
    .filter(item => item.text && needsChineseTranslation(item.text));
  if (pending.length === 0) return output;

  const batches = createTranslationBatches(pending.map(item => item.text));
  let translatedCount = 0;
  for (const batch of batches) {
    const url = `${config.endpoint}/translate?api-version=3.0&to=${encodeURIComponent(targetLanguage)}&textType=plain`;
    const headers = {
      'Content-Type': 'application/json',
      'Ocp-Apim-Subscription-Key': config.key,
    };
    if (config.region) headers['Ocp-Apim-Subscription-Region'] = config.region;

    let response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(batch.map(item => ({ Text: item.text }))),
        signal: AbortSignal.timeout(30000),
      });
    } catch (err) {
      console.warn(`⚠ Azure Translator 调用异常：${err.message}`);
      return null;
    }

    if (!response.ok) {
      const errorText = (await response.text()).replace(/\s+/g, ' ').slice(0, 400);
      console.warn(`⚠ Azure Translator API ${response.status} ${response.statusText}${errorText ? `，${errorText}` : ''}`);
      return null;
    }

    const data = await response.json();
    if (!Array.isArray(data) || data.length !== batch.length) {
      console.warn('⚠ Azure Translator 返回数量与请求不一致');
      return null;
    }
    data.forEach((item, batchIndex) => {
      const pendingItem = pending[batch[batchIndex].index];
      const translated = item?.translations?.[0]?.text?.trim();
      if (translated) output[pendingItem.index] = translated;
    });
    translatedCount += batch.length;
  }

  console.log(`  ✓ Azure Translator · ${translatedCount} 段`);
  return output;
}

const FALLBACK_TRANSLATION_PROMPT = `你是技术资讯翻译器。把输入数组中每一项翻译成自然、准确的简体中文。

项目名、仓库名、模型名、API 名、版本号和行业通用缩写可以保留英文。不要补充原文没有的事实，不要合并、拆分或调整顺序。

只输出 JSON，格式固定为 {"translations":["第一项译文","第二项译文"]}。translations 数量必须与输入 texts 数量完全相同。`;

function parseTranslationResponse(content) {
  const cleaned = String(content || '').replace(/^```(?:json)?\s*|\s*```$/g, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end < start) return null;

  try {
    const translations = JSON.parse(cleaned.slice(start, end + 1))?.translations;
    return Array.isArray(translations) ? translations : null;
  } catch {
    return null;
  }
}

async function translateTextsWithLLM(texts) {
  const output = [...texts];
  let pending = texts
    .map((text, index) => ({ index, text: String(text || '').trim() }))
    .filter(item => item.text && needsChineseTranslation(item.text));
  if (pending.length === 0) return output;
  const translationCount = pending.length;

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const content = await callLLM(
      FALLBACK_TRANSLATION_PROMPT,
      JSON.stringify({ texts: pending.map(item => item.text) }),
      { thinking: 'disabled', maxTokens: 6000, timeoutMs: 180000 }
    );
    const translations = parseTranslationResponse(content);
    if (!translations || translations.length !== pending.length || translations.some(item => typeof item !== 'string' || !item.trim())) {
      console.warn('⚠ 模型翻译返回格式不完整');
      return null;
    }

    translations.forEach((translation, index) => {
      output[pending[index].index] = translation.trim();
    });
    pending = output
      .map((text, index) => ({ index, text: String(text || '').trim() }))
      .filter(item => item.text && needsChineseTranslation(item.text));
    if (pending.length === 0) {
      console.log(`  ✓ 模型翻译 · ${translationCount} 段`);
      return output;
    }
    if (attempt === 1) console.warn(`⚠ 模型翻译仍有 ${pending.length} 段英文，仅重试这些字段`);
  }

  console.warn(`⚠ 模型翻译后仍有 ${pending.length} 段英文较多，交由最终周报检查判断`);
  return output;
}

const CHINESE_REVIEW_PROMPT = `你是中文技术编辑。请检查用户给出的 Markdown，并把所有面向读者的英文内容改成自然、准确的简体中文。

必须翻译新闻标题、项目描述、Release 摘要、新闻摘要和分析。项目名、仓库名、模型名、API 名、版本号、代码、URL 与行业通用缩写可以保留英文。不要直译项目名；原文被截断时删除不完整句子，不要续写。保留原有 Markdown 结构和全部链接，不添加原文没有的事实，不输出 frontmatter，也不要解释修改过程。`;

function stripMarkdownForLanguageCheck(line) {
  return line
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/`[^`]*`/g, '')
    .replace(/<[^>]+>/g, '')
    .replace(/^[#>*+\-\d.\s|]+/, '')
    .replace(/[|*_~]/g, ' ')
    .trim();
}

function isAllowedEnglishIdentifier(text) {
  if (/^[\w@.-]+\/[\w@.-]+$/.test(text)) return true;
  if (/^(?:OpenAI Codex CLI|OpenClaw|LangChain|LlamaIndex|CrewAI|Ollama|Goose|vLLM|Continue|MCP Servers?)\b[\w.=@+\-\s]*$/i.test(text)) return true;
  return false;
}

function findUntranslatedEnglishBlocks(markdown) {
  const issues = [];
  let inCodeFence = false;
  let inFrontmatter = false;
  let frontmatterClosed = false;

  markdown.split('\n').forEach((line, index) => {
    if (index === 0 && line.trim() === '---') {
      inFrontmatter = true;
      return;
    }
    if (inFrontmatter) {
      if (line.trim() === '---') {
        inFrontmatter = false;
        frontmatterClosed = true;
      }
      return;
    }
    if (!frontmatterClosed && line.trim() === '---') frontmatterClosed = true;
    if (line.trim().startsWith('```')) {
      inCodeFence = !inCodeFence;
      return;
    }
    if (inCodeFence || /^\s*\|/.test(line)) return;

    const text = stripMarkdownForLanguageCheck(line);
    if (!text || isAllowedEnglishIdentifier(text)) return;

    const latinCount = (text.match(/[A-Za-z]/g) || []).length;
    const cjkCount = (text.match(/[\u3400-\u9fff]/g) || []).length;
    const wordCount = (text.match(/[A-Za-z][A-Za-z'-]*/g) || []).length;
    const isHeading = /^#{2,4}\s/.test(line) || /^\s*(?:\d+\.\s*)?\*\*.+\*\*\s*$/.test(line);
    const englishHeading = isHeading && cjkCount === 0 && latinCount >= 24 && wordCount >= 4;
    const englishProse = !isHeading && latinCount >= 72 && (cjkCount === 0 || latinCount > cjkCount * 4);

    if (englishHeading || englishProse) {
      issues.push({ line: index + 1, text: text.slice(0, 120) });
    }
  });

  return issues;
}

async function ensureChineseWeeklyContent(content) {
  let issues = findUntranslatedEnglishBlocks(content);
  if (issues.length === 0) return content;

  console.warn(`⚠ 周报仍有 ${issues.length} 处英文内容，进行二次中文校对`);
  const revised = await callLLM(CHINESE_REVIEW_PROMPT, content, {
    thinking: 'disabled',
    maxTokens: 8000,
  });
  if (!revised) return null;

  issues = findUntranslatedEnglishBlocks(revised);
  if (issues.length > 0) {
    console.warn(`⚠ 中文校对后仍有 ${issues.length} 处英文内容，停止发布`);
    issues.slice(0, 5).forEach(issue => console.warn(`  L${issue.line} ${issue.text}`));
    return null;
  }

  return revised;
}

function checkPublishedReportLanguages() {
  const files = readdirSync(DOCS_DIR)
    .filter(name => /-(weekly|monthly)\.md$/.test(name))
    .sort();
  const failed = [];

  files.forEach(name => {
    const markdown = readFileSync(join(DOCS_DIR, name), 'utf-8');
    const issues = findUntranslatedEnglishBlocks(markdown);
    if (issues.length > 0) failed.push({ name, issues });
  });

  if (failed.length === 0) {
    console.log(`✅ ${files.length} 篇周报和月报均通过中文检查`);
    return true;
  }

  failed.forEach(({ name, issues }) => {
    console.error(`✗ ${name} 存在 ${issues.length} 处未翻译内容`);
    issues.slice(0, 8).forEach(issue => console.error(`  L${issue.line} ${issue.text}`));
  });
  return false;
}

const LEGACY_REPORT_TITLE_TRANSLATIONS = new Map([
  ['BeyondSWE: Do Current Code Agents Survive Beyond Single-Repo Fixing?', 'BeyondSWE：当前代码智能体能否处理单仓库修复之外的任务？'],
  ['Heterogeneous Agent Collaborative Reinforcement Learning (HACRL)', '异构智能体协同强化学习（HACRL）'],
  ['SkillNet: Create, Evaluate, and Connect AI Skills', 'SkillNet：创建、评估与连接 AI 技能'],
  ['Thinking as Recall: How Reasoning Unlocks Parametric Knowledge in LLMs', '把思考当作回忆：推理如何解锁大模型的参数化知识'],
  ['OpenClaw-RL: Train Any Agent Just by Chatting', 'OpenClaw-RL：通过对话训练任意智能体'],
]);

function fixPublishedReportLanguages() {
  const files = readdirSync(DOCS_DIR)
    .filter(name => /-(weekly|monthly)\.md$/.test(name))
    .sort();
  let updated = 0;

  files.forEach(name => {
    const filepath = join(DOCS_DIR, name);
    const original = readFileSync(filepath, 'utf-8');
    let markdown = original;
    LEGACY_REPORT_TITLE_TRANSLATIONS.forEach((translated, english) => {
      markdown = markdown.replaceAll(english, translated);
    });
    if (markdown === original) return;
    writeFileSync(filepath, markdown);
    updated += 1;
    console.log(`  ✓ ${name}`);
  });

  console.log(`\n✅ 已更新 ${updated} 篇历史报告`);
  return checkPublishedReportLanguages();
}

// ─────────────────────────────────────────────
// 每日速递
// ─────────────────────────────────────────────

function selectDailyNews(items) {
  const quotas = { '一手': 10, '开发者': 4, '社区': 4, '资讯': 6 };
  const selected = [];
  const sourceCounts = new Map();

  Object.entries(quotas).forEach(([type, limit]) => {
    const candidates = items.filter(item => item.sourceType === type);
    for (const item of candidates) {
      const sourceCount = sourceCounts.get(item.source) || 0;
      if (sourceCount >= 3) continue;
      selected.push(item);
      sourceCounts.set(item.source, sourceCount + 1);
      if (selected.filter(selectedItem => selectedItem.sourceType === type).length >= limit) break;
    }
  });

  return selected;
}

function buildDailySnapshot(rssItems, trending, releases, devtoolsReleases) {
  const parts = [];

  if (trending.length > 0) {
    parts.push('## 开源热门\n\n> 数据来源：[Trendshift](https://trendshift.io/) · [GitHub Trending](https://github.com/trending)\n');
    trending.slice(0, 5).forEach(r => {
      const desc = r.description && r.description.trim() ? r.description : '（无描述）';
      parts.push(`### [${r.fullName}](https://github.com/${r.fullName})\n**⭐ ${r.totalStars.toLocaleString()} · ${r.language}**\n\n${desc}\n`);
    });
  }

  if (releases.length > 0) {
    parts.push('## 版本更新\n');
    releases.forEach(r => {
      parts.push(`### ${r.alias} ${r.tag}\n\n${r.body.slice(0, 200)}...\n\n**链接**：${r.url}\n`);
    });
  }

  if (devtoolsReleases.length > 0) {
    parts.push('## 开发者工具\n');
    devtoolsReleases.forEach(r => {
      parts.push(`### ${r.alias} ${r.tag}\n\n${r.body.slice(0, 200)}...\n\n**链接**：${r.url}\n`);
    });
  }

  if (rssItems.length > 0) {
    parts.push('## 行业动态\n');
    selectDailyNews(rssItems).forEach(item => {
      const publishedAt = item.publishedAt ? ` · ${item.publishedAt}` : '';
      parts.push(`### [${item.title}](${item.link})\n\n${item.description || '原始来源未提供摘要。'}\n\n**来源**：${item.sourceType} · ${item.source}${publishedAt}\n`);
    });
  }

  return parts.join('\n');
}

async function generateDaily(force = false) {
  const today = new Date();
  const dateStr = today.toISOString().split('T')[0];
  const filename = `${dateStr}-daily.md`;
  const filepath = join(DAILY_CACHE_DIR, filename);
  const generatedAt = getGeneratedAt();

  mkdirSync(DAILY_CACHE_DIR, { recursive: true });

  if (existsSync(filepath) && !force) {
    console.log(`⏭ ${filename} 已存在，跳过`);
    return;
  }

  console.log(`\n📰 生成每日速递 (${dateStr})...`);

  const [rssItems, trending, releases, devtoolsReleases] = await Promise.all([
    fetchRSSNews(),
    fetchTrending(),
    fetchRecentReleases(),
    fetchDevtoolsReleases(),
  ]);

  if (rssItems.length === 0 && trending.length === 0 && releases.length === 0 && devtoolsReleases.length === 0) {
    console.log('所有数据源均为空，跳过生成');
    return;
  }

  const content = buildDailySnapshot(rssItems, trending, releases, devtoolsReleases);

  const md = `> 内部采集快照，不作为站点文章发布。
>
> 生成时间：${generatedAt.cn}（UTC: ${generatedAt.iso}）

${content}
`;

  writeFileSync(filepath, md);
  console.log(`\n✅ 已生成内部快照 ${filepath}`);
}

// ─────────────────────────────────────────────
// 每周总结
// ─────────────────────────────────────────────

const WEEKLY_SYSTEM_PROMPT = `你是一名长期做 AI Agent 工程的中文技术编辑。读者希望在十分钟左右看明白这一周真正影响开发、部署和技术选择的变化。

用户会提供七天内的采集快照。材料可能重复，也可能带有旧格式和论文内容。完全忽略论文、arXiv 与论文热度。只写已经形成产品、API、开源工具、版本变化、安全事件或工程实践的内容。

输出 Markdown，不要 frontmatter，不要解释生成过程。第一行写一个一级标题，作为本期主标题。标题应当概括本周最清楚的一条变化，控制在十二到二十八个汉字，不用口号和悬念。

## 本期主线

用两到三段自然中文讲清本周最值得留下的判断。判断要由后文至少三个具体事件支撑。可以承认材料的边界，不逐条预告，也不写泛泛的行业开场。

接着安排三到五个主题栏目。栏目来自本周材料中自然形成的问题，不套固定分类。每个栏目使用“## 01 栏目名”这样的二级标题，编号连续。每个栏目收两到四条信息，整期保留八到十四条。相近事件合并，官方发布与媒体转述重复时优先保留官方链接。

每条信息使用下面的形式。

### [中文标题](原始链接)

\`一手\` · \`来源名称\` · \`8 月 8 日\`

先用一到三句讲清发生了什么，保留会改变判断的版本号、数字、条件和限制。随后顺着事实说明它会影响谁的哪一步工作，或值得验证什么。段落数量按内容决定，不设置“为什么值得看”等固定标签。

第一项元数据只能写“一手”“开发者”“社区”或“资讯”。公司博客、官方文档和 GitHub Release 写“一手”。独立开发者原文写“开发者”。Hacker News 和趋势榜写“社区”。媒体报道写“资讯”。第二项写材料中的真实来源名。报道带有据报道、消息称或 reportedly 等不确定表述时，正文保留来源归属。

## 项目与版本

用 Markdown 表格列出三到六个确有工程影响的版本。列名固定为“项目”“版本或状态”“影响”“链接”。一行只放一个版本，链接指向对应的原始 Release。没有有效说明时宁可少写，前文已经讲透的项目不重复分析。

## 下周观察

写两到三个编号条目。每条提出一个具体问题，再给出下周能够公开验证的信号，例如版本发布、评测数据、API 变更或事故复盘。

写作约束
- 只使用输入材料，不能补写材料之外的事实、因果和数字。
- 中文标题和正文要自然。项目名、模型名、API 名、版本号和通用缩写可以保留英文。
- 摘要不完整时只使用能确认的部分。信息不足以支持一条完整内容时直接跳过，不向读者解释采集状态。
- 同一事件只写一次。多版本合并时，每个版本号必须有自己的链接。
- 内容要落到产品限制、工程步骤、成本、安全边界或验证动作。不要写“值得关注”“意义重大”“行业迎来变化”等空话。
- 不使用“本周要点”“值得花时间看”“工程师视角”“论文精选”等旧栏目。
- 正文不使用冒号、破折号和翻案句。Markdown 标题、表格分隔符与 URL 不受此限制。`;

const WEEKLY_REVIEW_PROMPT = `你是中文技术周报的终审编辑。用户会给出一份 Markdown 周报和结构问题。请修订全文并只输出修订后的 Markdown，不要解释。

第一行必须是一个一级标题。二级标题从“本期主线”开始，随后是三到五个连续编号的主题栏目，最后依次为“项目与版本”“下周观察”。主题栏目合计保留八到十四个三级标题，每条带一行“来源类型 · 来源名称 · 日期”元数据，来源类型只能是一手、开发者、社区或资讯。不要给每条强加相同的说明标签。项目与版本使用固定四列表格。下周观察保留两到三个可验证条目。

删除论文、arXiv、重复事件和空泛判断。保留有效链接，不增加输入材料之外的事实。报道中的不确定表述要保留来源归属。正文不使用冒号、破折号和翻案句，项目名、模型名、API 名与版本号可以保留英文。`;

function findWeeklyStructureIssues(content) {
  const issues = [];
  const headings = [...content.matchAll(/^## ([^#\n].*)$/gm)].map(match => match[1].trim());
  const headline = content.match(/^# ([^#\n].*)$/m)?.[1]?.trim() || '';
  const themeHeadings = headings.slice(1, -2);

  if (!content.trimStart().startsWith('# ') || !headline || headline.length < 8 || headline.length > 40) issues.push('第一行需要八到四十字的本期主标题');
  if (headings[0] !== '本期主线') issues.push('第一个二级标题必须是“本期主线”');
  if (headings.at(-2) !== '项目与版本' || headings.at(-1) !== '下周观察') issues.push('最后两个二级标题必须是“项目与版本”和“下周观察”');
  if (themeHeadings.length < 3 || themeHeadings.length > 5) issues.push('主题栏目必须为三到五个');
  if (themeHeadings.some((heading, index) => !new RegExp(`^${String(index + 1).padStart(2, '0')}\\s+\\S`).test(heading))) {
    issues.push('主题栏目必须使用连续的两位编号');
  }

  if (/^## (本周要点|值得花时间看|本周热门项目|本周论文精选|本周论文亮点|论文精选|本周版本更新|工程师视角)$/m.test(content)) {
    issues.push('仍包含旧栏目');
  }

  if (/arxiv\.org|`论文`|^#{2,4} .*论文/gim.test(content)) issues.push('周报仍包含论文内容');

  if (/[：—]/.test(content)) issues.push('正文仍有冒号或破折号');
  if (/(?:不是|并非|不再|不在于).{0,60}(?:而是|在于)|看似.{0,60}实则/s.test(content)) issues.push('正文仍有翻案句');
  if (/(摘要截断|摘要被截断|材料只有|工程回路)/.test(content)) issues.push('正文仍有内部采集状态或空泛表达');
  if (/(赋能|抓手|商业闭环|价值闭环|能力沉淀|拉通|底层逻辑|顶层设计|认知跃迁|价值释放|能力建设|降本增效|内容矩阵|全链路|组合拳|打开想象空间|结构性机会|关键命题|深层逻辑|技术底座|公共底座|技术主权|单点风险|主脊柱|材料锚点|认知增量|迭代闭环)/.test(content)) {
    issues.push('正文仍有模型化黑话');
  }

  const themesStart = content.indexOf(`## ${themeHeadings[0] || '__missing__'}`);
  const versionsStart = content.indexOf('## 项目与版本');
  const featured = themesStart >= 0 && versionsStart > themesStart ? content.slice(themesStart, versionsStart) : '';
  const featuredCount = (featured.match(/^###\s+/gm) || []).length;
  const metadataLines = featured.match(/^`(?:一手|开发者|社区|资讯)` · `[^`\n]+` · `\d{1,2} 月 \d{1,2} 日`$/gm) || [];

  if (featuredCount < 8 || featuredCount > 14) issues.push('主题信息必须为八到十四条');
  if (metadataLines.length !== featuredCount) issues.push('每条主题信息都要有来源类型、来源名称和日期');
  if (new Set(metadataLines.map(line => line.match(/^`([^`]+)`/)?.[1])).size < 2) issues.push('信息来源类型过于单一');

  const versionSection = content.match(/## 项目与版本\s*([\s\S]*?)\n## 下周观察/)?.[1] || '';
  if (!/^\|\s*项目\s*\|\s*版本或状态\s*\|\s*影响\s*\|\s*链接\s*\|/m.test(versionSection)) {
    issues.push('项目与版本缺少固定四列表格');
  }
  const versionRows = versionSection.split('\n').filter(line => /^\|.+\|$/.test(line)).slice(2);
  if (versionRows.length < 3 || versionRows.length > 6) issues.push('项目与版本必须为三到六行');
  if (versionRows.some(line => line.split('|')[2]?.includes(' / '))) {
    issues.push('项目与版本表仍有一行合并多个版本');
  }

  const watchSection = content.match(/## 下周观察\s*([\s\S]*)$/)?.[1] || '';
  const watchCount = (watchSection.match(/^\d+\.\s+/gm) || []).length;
  if (watchCount < 2 || watchCount > 3) issues.push('下周观察必须为两到三个编号条目');

  return issues;
}

function extractWeeklyDocument(content) {
  const match = content.match(/^# ([^#\n].*)$/m);
  return {
    headline: match?.[1]?.trim() || '',
    content: match ? content.slice(match.index + match[0].length).trim() : content.trim(),
  };
}

function analyzeWeeklyContent(content) {
  const themeHeadings = [...content.matchAll(/^## (\d{2})\s+(.+)$/gm)];
  const sourceLines = [...content.matchAll(/^`(?:一手|开发者|社区|资讯)` · `([^`\n]+)` · `/gm)];
  const themesStart = themeHeadings[0]?.index ?? -1;
  const versionsStart = content.indexOf('## 项目与版本');
  const themeContent = themesStart >= 0 && versionsStart > themesStart ? content.slice(themesStart, versionsStart) : '';
  const plainLength = content
    .replace(/https?:\/\/\S+/g, '')
    .replace(/[`*_~#|\[\]()>-]/g, '')
    .replace(/\s+/g, '').length;
  return {
    themeCount: themeHeadings.length,
    storyCount: (themeContent.match(/^###\s+/gm) || []).length,
    sourceCount: new Set(sourceLines.map(match => match[1])).size,
    readMinutes: Math.max(4, Math.ceil(plainLength / 500)),
  };
}

function compactWeeklySnapshots(snapshots, limit = 160) {
  const candidates = [];

  snapshots.forEach(({ date, raw }) => {
    let section = '';
    let item = null;
    const flush = () => {
      if (!item || /论文|arxiv/i.test(`${section} ${item.heading} ${item.lines.join(' ')}`)) return;
      const body = item.lines.join('\n').trim();
      const url = `${item.heading}\n${body}`.match(/https?:\/\/[^\s)]+/)?.[0] || '';
      const titleKey = normalizeNewsTitle(item.heading.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1'));
      candidates.push({
        key: url ? normalizeNewsUrl(url) : titleKey,
        date,
        section,
        markdown: `### ${item.heading}\n\n${body}`.slice(0, 1800),
      });
    };

    raw.split('\n').forEach(line => {
      const h2 = line.match(/^##\s+(.+)/);
      if (h2) {
        flush();
        item = null;
        section = h2[1].trim();
        return;
      }
      const h3 = line.match(/^###\s+(.+)/);
      if (h3) {
        flush();
        item = { heading: h3[1].trim(), lines: [] };
        return;
      }
      if (item) item.lines.push(line);
    });
    flush();
  });

  const deduped = new Map();
  candidates.forEach(candidate => {
    const key = candidate.key || `${candidate.date}-${candidate.section}-${candidate.markdown.slice(0, 80)}`;
    deduped.set(key, candidate);
  });

  return [...deduped.values()].slice(-limit).map(candidate => (
    `## ${candidate.date} · ${candidate.section}\n\n${candidate.markdown}`
  )).join('\n\n');
}

const WEEKLY_FALLBACK_GROUPS = [
  {
    key: 'agent-security',
    label: 'Agent 与安全',
    pattern: /\b(agent|mcp|sandbox|security|secure|permission|auth|oauth|privacy|prompt injection|guardrail|tool call)\b|智能体|沙箱|安全|权限|隐私|注入|工具调用/i,
    intro: '权限、沙箱和数据处理方面的变化集中在这里。每条都保留原始发布页，方便继续核对适用范围。',
  },
  {
    key: 'devtools',
    label: '开发工具',
    pattern: /\b(codex|claude code|cursor|opencode|goose|gemini cli|aider|continue|developer tool|coding|code hosting|ide|cli)\b|开发工具|编码|代码托管/i,
    intro: '这一组主要影响编码、任务管理和开发环境。版本号与发布链接保留原样，便于直接回到变更记录。',
  },
  {
    key: 'models-runtime',
    label: '模型与推理',
    pattern: /\b(model|llm|gpt|claude|gemini|qwen|deepseek|llama|ollama|vllm|inference|embedding|multimodal|vision|token)\b|模型|推理|多模态|向量|上下文/i,
    intro: '模型、推理运行时和性能数据放在这一栏。厂商公布的数字仍需在固定任务和硬件上复测。',
  },
  {
    key: 'products-infra',
    label: '产品与基础设施',
    pattern: /.*/,
    intro: '其余变化落在产品接口、数据处理和部署设施。采用前需要继续核对地区、账户和版本条件。',
  },
];

const WEEKLY_SOURCE_TYPE_PRIORITY = new Map([
  ['一手', 0],
  ['开发者', 1],
  ['资讯', 2],
  ['社区', 3],
]);

let weeklyReleaseAliasesCache;
function getWeeklyReleaseAliases() {
  if (weeklyReleaseAliasesCache) return weeklyReleaseAliasesCache;
  weeklyReleaseAliasesCache = [
    ...loadWatchlist('watched-repos.json'),
    ...loadWatchlist('watched-devtools.json'),
  ].map(item => item.alias).sort((a, b) => b.length - a.length);
  return weeklyReleaseAliasesCache;
}

function parseMarkdownHeadingLink(heading) {
  const match = heading.match(/^\[([^\]]+)]\((https?:\/\/[^)]+)\)$/);
  return match ? { title: match[1].trim(), url: normalizeNewsUrl(match[2]) } : null;
}

function cleanWeeklyCandidateSummary(lines) {
  const text = lines.join('\n')
    .replace(/^\*\*(?:来源|链接)\*\*[：:].*$/gm, ' ')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/!?\[([^\]]*)]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[>*_`|]/g, ' ')
    .replace(/\.{3,}|…+/g, ' ')
    .replace(/原始来源未提供摘要。?/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.slice(0, 420);
}

function extractWeeklyCandidates(snapshots) {
  const releaseAliases = getWeeklyReleaseAliases();
  const knownSections = new Set(['开源热门', '版本更新', '开发者工具', '行业动态']);
  const candidates = [];

  snapshots.forEach(({ date, raw }) => {
    let section = '';
    let item = null;
    const flush = () => {
      if (!item) return;
      const body = item.lines.join('\n');
      const headingLink = parseMarkdownHeadingLink(item.heading);
      const explicitUrl = body.match(/\*\*链接\*\*[：:]\s*(https?:\/\/\S+)/)?.[1];
      const sourceLine = body.match(/\*\*来源\*\*[：:]\s*([^\n]+)/)?.[1] || '';
      const sourceParts = sourceLine.split('·').map(part => cleanFeedText(part)).filter(Boolean);
      const sourceType = WEEKLY_SOURCE_TYPE_PRIORITY.has(sourceParts[0])
        ? sourceParts[0]
        : section === '开源热门' ? '社区' : section === '行业动态' ? '资讯' : '一手';
      const source = sourceParts[1]
        || (section === '开源热门' ? 'Trendshift' : section === '行业动态' ? '原始来源' : 'GitHub Releases');
      const url = normalizeNewsUrl(headingLink?.url || explicitUrl || '');
      const title = headingLink?.title || cleanFeedText(item.heading);
      const summary = cleanWeeklyCandidateSummary(item.lines);

      if (url && title && !/论文|arxiv/i.test(`${section} ${title} ${summary} ${url}`)) {
        candidates.push({ date, section, title, url, summary, sourceType, source });
      }
      item = null;
    };

    raw.split('\n').forEach(line => {
      const h2 = line.match(/^##\s+(.+)/)?.[1]?.trim();
      if (h2 && knownSections.has(h2)) {
        flush();
        section = h2;
        return;
      }

      const heading = line.match(/^###\s+(.+)/)?.[1]?.trim();
      if (heading) {
        const isRelease = ['版本更新', '开发者工具'].includes(section)
          && releaseAliases.some(alias => heading === alias || heading.startsWith(`${alias} `));
        const isLinkedItem = ['开源热门', '行业动态'].includes(section) && Boolean(parseMarkdownHeadingLink(heading));
        if (isRelease || isLinkedItem) {
          flush();
          item = { heading, lines: [] };
          return;
        }
      }
      if (item) item.lines.push(line);
    });
    flush();
  });

  const deduped = new Map();
  candidates.forEach(candidate => deduped.set(candidate.url || normalizeNewsTitle(candidate.title), candidate));
  return [...deduped.values()];
}

function classifyWeeklyCandidate(candidate) {
  const text = `${candidate.section} ${candidate.title} ${candidate.summary}`;
  return WEEKLY_FALLBACK_GROUPS.find(group => group.pattern.test(text))?.key || 'products-infra';
}

function compareWeeklyCandidates(a, b) {
  return (WEEKLY_SOURCE_TYPE_PRIORITY.get(a.sourceType) ?? 9) - (WEEKLY_SOURCE_TYPE_PRIORITY.get(b.sourceType) ?? 9)
    || b.date.localeCompare(a.date)
    || b.summary.length - a.summary.length;
}

function selectWeeklyFallbackCandidates(candidates, limit = 12) {
  const grouped = new Map(WEEKLY_FALLBACK_GROUPS.map(group => [group.key, []]));
  candidates.forEach(candidate => grouped.get(classifyWeeklyCandidate(candidate)).push(candidate));
  grouped.forEach(items => items.sort(compareWeeklyCandidates));

  const selected = [];
  const selectedUrls = new Set();
  const take = candidate => {
    if (!candidate || selectedUrls.has(candidate.url) || selected.length >= limit) return;
    selected.push(candidate);
    selectedUrls.add(candidate.url);
  };

  WEEKLY_FALLBACK_GROUPS.forEach(group => {
    const items = grouped.get(group.key);
    const first = items[0];
    take(first);
    take(items.find(candidate => candidate.sourceType !== first?.sourceType));
  });
  const largestGroup = Math.max(...[...grouped.values()].map(items => items.length));
  for (let index = 0; index < largestGroup && selected.length < limit; index += 1) {
    WEEKLY_FALLBACK_GROUPS.forEach(group => take(grouped.get(group.key)[index]));
  }
  candidates.slice().sort(compareWeeklyCandidates).forEach(take);
  return selected;
}

function sanitizeTranslatedWeeklyText(text) {
  const replacements = new Map([
    ['赋能', '支持'],
    ['底层逻辑', '工作方式'],
    ['技术底座', '技术基础'],
    ['能力建设', '功能完善'],
    ['降本增效', '降低成本并提高效率'],
    ['全链路', '完整流程'],
    ['闭环', '完整流程'],
  ]);
  let result = String(text || '')
    .replace(/[：—]/g, '，')
    .replace(/而是/g, '而改为')
    .replace(/在于/g, '取决于')
    .replace(/\s+/g, ' ')
    .trim();
  replacements.forEach((replacement, phrase) => {
    result = result.replaceAll(phrase, replacement);
  });
  return result;
}

function trimWeeklySummary(text, maxLength = 280) {
  const cleaned = sanitizeTranslatedWeeklyText(text).replace(/[.。\s]*(?:\.\.\.|…)+\s*$/, '').trim();
  if (cleaned.length <= maxLength) return cleaned;
  const excerpt = cleaned.slice(0, maxLength);
  const lastStop = Math.max(...['。', '！', '？', '.', '!', '?'].map(mark => excerpt.lastIndexOf(mark)));
  return lastStop >= 100 ? excerpt.slice(0, lastStop + 1) : `${excerpt.trim()}…`;
}

function escapeMarkdownText(text) {
  return String(text || '').replace(/([\[\]|])/g, '\\$1');
}

function formatSnapshotDate(date) {
  const [, month, day] = date.split('-').map(Number);
  return `${month} 月 ${day} 日`;
}

function getReleaseIdentity(candidate) {
  const alias = getWeeklyReleaseAliases().find(name => candidate.title === name || candidate.title.startsWith(`${name} `));
  if (!alias) return null;
  return {
    project: alias,
    version: candidate.title.slice(alias.length).trim() || '更新',
  };
}

async function buildTranslatedWeeklyFallback(snapshots) {
  const candidates = extractWeeklyCandidates(snapshots);
  const selected = selectWeeklyFallbackCandidates(candidates);
  const selectedGroups = WEEKLY_FALLBACK_GROUPS.filter(group => selected.some(candidate => classifyWeeklyCandidate(candidate) === group.key));
  const versionCandidates = candidates
    .filter(candidate => ['版本更新', '开发者工具'].includes(candidate.section) && getReleaseIdentity(candidate))
    .sort(compareWeeklyCandidates)
    .slice(0, 5);

  if (selected.length < 8 || selectedGroups.length < 3 || versionCandidates.length < 3) {
    throw new Error(`规则周报候选不足，信息 ${selected.length} 条，栏目 ${selectedGroups.length} 个，版本 ${versionCandidates.length} 条`);
  }

  const translatedFields = [];
  selected.forEach(candidate => translatedFields.push(candidate.title, candidate.summary || candidate.title));
  versionCandidates.forEach(candidate => translatedFields.push(candidate.summary || candidate.title));
  let translated = await translateTextsWithAzure(translatedFields);
  if (!translated) {
    console.warn('  ↳ Azure Translator 不可用，改用模型翻译规则周报字段');
    translated = await translateTextsWithLLM(translatedFields);
  }
  if (!translated) {
    throw new Error('Azure Translator 与模型翻译均不可用');
  }

  let cursor = 0;
  const translatedCandidates = selected.map(candidate => ({
    ...candidate,
    translatedTitle: sanitizeTranslatedWeeklyText(translated[cursor++]),
    translatedSummary: trimWeeklySummary(translated[cursor++]),
  }));
  const translatedVersions = versionCandidates.map(candidate => ({
    ...candidate,
    translatedSummary: trimWeeklySummary(translated[cursor++], 100),
  }));

  const leadingLabel = selectedGroups[0].label;
  const headline = `本周 ${leadingLabel}出现集中更新`;
  const groupLabels = selectedGroups.map(group => group.label).join('、');
  const parts = [
    `# ${headline}`,
    '',
    '## 本期主线',
    '',
    `本周收录的变化主要落在 ${groupLabels}。内容优先保留官方发布、项目 Release 和开发者原文，涉及测试结果和产品声明时仍以链接中的原始条件为准。`,
    '',
    '以下条目保留版本号、公开条件和来源日期。相同事件已经按原始链接去重，后续变化可以直接回到发布页继续核对。',
    '',
  ];

  selectedGroups.forEach((group, index) => {
    parts.push(`## ${String(index + 1).padStart(2, '0')} ${group.label}`, '', group.intro, '');
    translatedCandidates
      .filter(candidate => classifyWeeklyCandidate(candidate) === group.key)
      .forEach(candidate => {
        parts.push(
          `### [${escapeMarkdownText(candidate.translatedTitle)}](${candidate.url})`,
          '',
          `\`${candidate.sourceType}\` · \`${candidate.source}\` · \`${formatSnapshotDate(candidate.date)}\``,
          '',
          candidate.translatedSummary || candidate.translatedTitle,
          ''
        );
      });
  });

  parts.push(
    '## 项目与版本',
    '',
    '| 项目 | 版本或状态 | 影响 | 链接 |',
    '| --- | --- | --- | --- |'
  );
  translatedVersions.forEach(candidate => {
    const identity = getReleaseIdentity(candidate);
    parts.push(`| ${escapeMarkdownText(identity.project)} | ${escapeMarkdownText(identity.version)} | ${escapeMarkdownText(candidate.translatedSummary || '查看发布说明')} | [Release](${candidate.url}) |`);
  });

  const watchCandidates = translatedCandidates.slice(0, 3);
  parts.push('', '## 下周观察', '');
  watchCandidates.forEach((candidate, index) => {
    parts.push(`${index + 1}. ${candidate.translatedTitle} 是否发布后续版本或补充说明。可以检查原始发布页和 Release 记录。`);
  });

  const content = parts.join('\n').trim();
  const issues = findWeeklyStructureIssues(content);
  if (issues.length > 0) throw new Error(`规则周报未通过结构检查，${issues.join('；')}`);
  const languageIssues = findUntranslatedEnglishBlocks(content);
  if (languageIssues.length > 0) {
    languageIssues.slice(0, 5).forEach(issue => console.warn(`  L${issue.line} ${issue.text}`));
    throw new Error(`规则周报仍有 ${languageIssues.length} 处未翻译正文`);
  }
  console.log(`  ✓ 无 LLM 周报 · ${translatedCandidates.length} 条信息 · ${selectedGroups.length} 个栏目`);
  return content;
}

async function ensureWeeklyStructure(content) {
  let issues = findWeeklyStructureIssues(content);
  if (issues.length === 0) return content;

  console.warn(`⚠ 周报结构有 ${issues.length} 个问题，进行一次自动返工`);
  const revised = await callLLM(
    `${WEEKLY_REVIEW_PROMPT}\n\n当前结构问题：\n- ${issues.join('\n- ')}`,
    content,
    { thinking: 'disabled', maxTokens: 12000 }
  );
  if (!revised) return null;

  issues = findWeeklyStructureIssues(revised);
  if (issues.length > 0) {
    console.warn(`⚠ 自动返工后仍有结构问题：${issues.join('；')}`);
    return null;
  }

  return revised;
}

async function generateWeekly(force = false) {
  const today = new Date();
  const weekStart = new Date(today);
  weekStart.setDate(today.getDate() - today.getDay() - 6);
  const weekEnd = new Date(weekStart);
  weekEnd.setDate(weekStart.getDate() + 6);

  const startStr = weekStart.toISOString().split('T')[0];
  const endStr = weekEnd.toISOString().split('T')[0];
  const filename = `${startStr}-weekly.md`;
  const filepath = join(DOCS_DIR, filename);
  if (existsSync(filepath) && !force) {
    console.log(`⏭ ${filename} 已存在，跳过`);
    return;
  }

  console.log(`\n📋 生成周报 (${startStr} ~ ${endStr})...`);

  if (!existsSync(DAILY_CACHE_DIR)) {
    console.log('本周没有每日采集快照，跳过');
    return;
  }

  const files = readdirSync(DAILY_CACHE_DIR)
    .filter(f => {
      const date = f.match(/^(\d{4}-\d{2}-\d{2})-daily\.md$/)?.[1];
      return date && date >= startStr && date <= endStr;
    })
    .sort();

  if (files.length === 0) {
    console.log('本周没有每日速递文件，跳过');
    return;
  }

  const snapshots = files.map(f => ({
    date: f.replace('-daily.md', ''),
    raw: readFileSync(join(DAILY_CACHE_DIR, f), 'utf-8'),
  }));
  const dailyContents = compactWeeklySnapshots(snapshots);
  if (!dailyContents) throw new Error('本周采集快照没有可用于周报的有效条目');
  console.log(`  已将 ${files.length} 份快照压缩为 ${dailyContents.length.toLocaleString()} 字符的候选材料`);

  const llmResult = await callLLM(WEEKLY_SYSTEM_PROMPT, dailyContents, {
    thinking: 'disabled',
    maxTokens: 12000,
    timeoutMs: 300000,
  });
  let checkedContent = null;
  if (llmResult) {
    const structuredContent = await ensureWeeklyStructure(llmResult);
    if (structuredContent) checkedContent = await ensureChineseWeeklyContent(structuredContent);
    if (checkedContent && findWeeklyStructureIssues(checkedContent).length > 0) checkedContent = null;
  }
  if (!checkedContent) {
    console.warn('  ↳ LLM 编辑稿不可用，改用信源筛选、规则分栏与字段翻译');
    checkedContent = await buildTranslatedWeeklyFallback(snapshots);
  }
  const { headline, content } = extractWeeklyDocument(checkedContent);
  const stats = analyzeWeeklyContent(content);
  const description = `${headline}，整理本周影响 AI Agent 开发与部署的关键变化`;

  const md = `---
title: ${JSON.stringify(`周报 ${startStr} ~ ${endStr}`)}
description: ${JSON.stringify(description)}
date: ${endStr}
lastUpdated: ${endStr}
headline: ${JSON.stringify(headline)}
reportFormat: modular
snapshotCount: ${files.length}
storyCount: ${stats.storyCount}
themeCount: ${stats.themeCount}
sourceCount: ${stats.sourceCount}
readMinutes: ${stats.readMinutes}
---

> 本周从 ${files.length} 份内部快照中去重整理，信息截止 ${endStr}。项目名、模型名与版本号保留英文。

${content}
`;

  writeFileSync(filepath, md);
  console.log(`\n✅ 已生成 ${filepath}`);
}

// ─────────────────────────────────────────────
// 入口
// ─────────────────────────────────────────────

function runCli() {
  const args = process.argv.slice(2);
  const mode = args.find(arg => ['--daily', '--weekly', '--fix-language', '--check-language', '--check-sources'].includes(arg));
  const force = args.includes('--force');

  if (mode === '--daily') {
    generateDaily(force).catch(err => { console.error(err); process.exit(1); });
  } else if (mode === '--weekly') {
    generateWeekly(force).catch(err => { console.error(err); process.exit(1); });
  } else if (mode === '--fix-language') {
    if (!fixPublishedReportLanguages()) process.exit(1);
  } else if (mode === '--check-language') {
    if (!checkPublishedReportLanguages()) process.exit(1);
  } else if (mode === '--check-sources') {
    checkNewsSources().catch(err => { console.error(err); process.exit(1); });
  } else {
    console.log(`AI News v2 — 技术日报生成器

用法：
  node scripts/fetch-ai-news.mjs --daily    生成内部采集快照（不发布）
  node scripts/fetch-ai-news.mjs --weekly   生成每周总结
  node scripts/fetch-ai-news.mjs --fix-language   修复历史报告中已知的英文标题
  node scripts/fetch-ai-news.mjs --check-language  检查已发布周报和月报是否仍有英文正文
  node scripts/fetch-ai-news.mjs --check-sources   检查 RSS 消息源和近 72 小时内容
  加 --force 强制覆盖已存在文件

数据源：
  • RSS: ${RSS_FEEDS.map(f => f.name).join(', ')}
  • GitHub Trending (AI 关键词过滤, via Trendshift)
  • Release Watchlist (scripts/watched-repos.json)
  • Devtools Watchlist (scripts/watched-devtools.json)

环境变量：
  DEEPSEEK_API_KEY   — DeepSeek 官方 API Key（周报自然编辑主通道）
  DEEPSEEK_BASE_URL  — API 地址（默认 https://api.deepseek.com）
  DEEPSEEK_MODEL       — 模型名称（默认 deepseek-v4-flash）
  OPENAI_API_KEY       — OpenAI 兼容备用通道令牌（可选）
  OPENAI_BASE_URL      — 备用 API 地址（默认 https://api.openai.com/v1）
  OPENAI_MODEL         — 备用模型（默认 gpt-4o-mini）
  AZURE_TRANSLATOR_KEY      — 规则周报优先使用的 Azure Translator Key（可选）
  AZURE_TRANSLATOR_REGION   — Translator 资源区域
  AZURE_TRANSLATOR_ENDPOINT — 可选，默认官方全局端点
  GITHUB_TOKEN         — GitHub API 认证（可选，提升速率限制）`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) runCli();

export {
  analyzeWeeklyContent,
  buildTranslatedWeeklyFallback,
  callLLM,
  compactWeeklySnapshots,
  extractWeeklyCandidates,
  extractWeeklyDocument,
  findUntranslatedEnglishBlocks,
  findWeeklyStructureIssues,
  getAzureTranslatorConfig,
  getLLMProviders,
  translateTextsWithAzure,
  translateTextsWithLLM,
};
