import { describe, expect, it } from 'vitest';
import { generateTheme } from '../../tools/generate.js';
import { checkThemeContract } from '../../tools/contract-check.js';

const SHA = '0123456789abcdef0123456789abcdef01234567';

describe('Milestone M5: SEO & Accessibility Verification Suite', () => {
  it('generates a theme that satisfies all contract rules with 0 findings', async () => {
    const { xml } = await generateTheme({ sha: SHA, write: false });
    const findings = checkThemeContract(xml);
    expect(findings).toEqual([]);
  });

  describe('SEO Metadata in <head> (R-SEO-2, R-SEO-3)', () => {
    it('declares all-head-content macro providing native canonical URL without duplicates (R-SEO-2 AC4)', async () => {
      const { xml } = await generateTheme({ sha: SHA, write: false });
      expect(xml).toMatch(/<head>[\s\S]*<b:include data="blog" name="all-head-content"\/>[\s\S]*<\/head>/);
      expect(xml).not.toMatch(/<link rel="canonical"/);
    });

    it('declares robots directives for search, archive, and paginated views (R-SEO-3)', async () => {
      const { xml } = await generateTheme({ sha: SHA, write: false });
      expect(xml).toMatch(/<b:if cond="data:view\.isSearch or data:view\.isArchive or \(data:view\.isMultipleItems and data:newerPageUrl\)">[\s\S]*?<meta [^>]*name="robots"[^>]*content="noindex, follow"[^>]*\/>/);
      expect(xml).toMatch(/<meta [^>]*name="robots"[^>]*content="index, follow, max-snippet:-1, max-image-preview:large, max-video-preview:-1"[^>]*\/>/);
    });

    it('declares OpenGraph semantic type and site name tags (R-SEO-2 AC1, AC2)', async () => {
      const { xml } = await generateTheme({ sha: SHA, write: false });
      expect(xml).toMatch(/<meta property="og:site_name" expr:content="data:blog\.title\.escaped"\/>/);
      expect(xml).toMatch(/<meta property="og:type" content="article"\/>/);
      expect(xml).toMatch(/<meta property="og:type" content="website"\/>/);
    });

    it('declares Twitter card meta tags and creator attributes (R-SEO-2 AC1)', async () => {
      const { xml } = await generateTheme({ sha: SHA, write: false });
      expect(xml).toMatch(/<meta [^>]*name="twitter:site"[^>]*content="@redwancse"[^>]*\/>/);
      expect(xml).toMatch(/<meta [^>]*name="twitter:creator"[^>]*content="@redwancse"[^>]*\/>/);
      expect(xml).toMatch(/<meta [^>]*name="twitter:card"[^>]*content="summary_large_image"[^>]*\/>/);
      expect(xml).toMatch(/<meta [^>]*name="twitter:card"[^>]*content="summary"[^>]*\/>/);
      expect(xml).toMatch(/<meta [^>]*name="twitter:title"[^>]*expr:content="data:view\.title\.escaped"[^>]*\/>/);
      expect(xml).toMatch(/name="twitter:description"/);
      expect(xml).toMatch(/name="twitter:image"/);
    });
  });

  describe('Schema.org JSON-LD Structured Data (R-SEO-1)', () => {
    it('declares WebSite structured data with SearchAction on homepage and search views', async () => {
      const { xml } = await generateTheme({ sha: SHA, write: false });
      expect(xml).toMatch(/<b:if cond="data:view\.isHomepage or data:view\.isSearch">[\s\S]*?"@type": "WebSite"[\s\S]*?"@type": "SearchAction"[\s\S]*?<\/b:if>/);
    });

    it('declares BlogPosting structured data on single post views', async () => {
      const { xml } = await generateTheme({ sha: SHA, write: false });
      expect(xml).toMatch(/<b:if cond="data:view\.isPost">[\s\S]*?"@type": "BlogPosting"[\s\S]*?"headline": "<data:view\.title\.jsonEscaped\/>"[\s\S]*?"@type": "Person"[\s\S]*?"@type": "Organization"[\s\S]*?<\/b:if>/);
    });

    it('ensures all JSON-LD interpolations use .jsonEscaped (R-V3-2 AC5)', async () => {
      const { xml } = await generateTheme({ sha: SHA, write: false });
      const scriptBlocks = [...xml.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
      expect(scriptBlocks.length).toBeGreaterThanOrEqual(2);

      for (const match of scriptBlocks) {
        const body = match[1] ?? '';
        const dataTags = [...body.matchAll(/<data:([^>]+)\/>/g)];
        for (const dataMatch of dataTags) {
          const expr = dataMatch[1] ?? '';
          expect(expr.endsWith('.jsonEscaped'), `<data:${expr}/> must end with .jsonEscaped`).toBe(true);
        }

        const evalTags = [...body.matchAll(/<b:eval\s+expr=['"]([^'"]+)['"]\/>/g)];
        for (const evalMatch of evalTags) {
          const expr = evalMatch[1] ?? '';
          expect(expr.trim().endsWith('.jsonEscaped'), `<b:eval expr="${expr}"/> must end with .jsonEscaped`).toBe(true);
        }
      }
    });
  });

  describe('Heading Hierarchy & Accessibility Landmarks (R-A11Y-1, R-A11Y-2, R-A11Y-3)', () => {
    it('demotes Header1 site-title to p on single item views and emits h1 on index views (R-A11Y-3 AC1)', async () => {
      const { xml } = await generateTheme({ sha: SHA, write: false });
      const headerWidget = xml.match(/<b:widget\b[^>]*\bid="Header1"[\s\S]*?<\/b:widget>/);
      expect(headerWidget).not.toBeNull();
      const content = headerWidget![0];
      expect(content).toContain('cond="not data:view.isSingleItem"');
      expect(content).toMatch(/<h1 class="site-title">[\s\S]*?<p class="site-title">/);
    });

    it('emits h1 for post title on single items and h2 on multiple items (R-A11Y-3 AC1)', async () => {
      const { xml } = await generateTheme({ sha: SHA, write: false });
      const blogWidget = xml.match(/<b:widget\b[^>]*\bid="Blog1"[\s\S]*?<\/b:widget>/);
      expect(blogWidget).not.toBeNull();
      const content = blogWidget![0];
      expect(content).toMatch(/<b:includable id="postTitle" var="post">[\s\S]*?<h1 class="post-title" itemprop="name headline">[\s\S]*?<h2 class="post-title" itemprop="name headline">/);
    });

    it('places skip link before banner targeting main#content (R-A11Y-2 AC2)', async () => {
      const { xml } = await generateTheme({ sha: SHA, write: false });
      expect(xml).toMatch(/<body[^>]*>[\s\S]*<a class="skip-link" href="#content">Skip to content<\/a>[\s\S]*<div class="header-outer" role="banner">[\s\S]*<main class="main-content" id="content" role="main">/);
    });

    it('contains no nested nav landmarks (R-A11Y-1)', async () => {
      const { xml } = await generateTheme({ sha: SHA, write: false });
      expect(xml).toContain('<div class="nav-container">');
      expect(xml).not.toMatch(/<nav\b[^>]*>(?:(?!<\/nav>)[\s\S])*<nav\b/i);
    });
  });

  describe('Blog1 Widget Dispatch & 20 Defensive Empty Includables', () => {
    it('dispatches views via native super.main delegation with custom sub-includables', async () => {
      const { xml } = await generateTheme({ sha: SHA, write: false });
      const blogWidget = xml.match(/<b:widget\b[^>]*\bid="Blog1"[\s\S]*?<\/b:widget>/);
      expect(blogWidget).not.toBeNull();
      const content = blogWidget![0];
      expect(content).toMatch(/<b:include\s+name=["']super\.main["']\s*\/>/);
      expect(content).toMatch(/<b:includable id="postCommentsAndAd" var="post">/);
      expect(content).toMatch(/<b:includable id="post" var="post">/);
      expect(content).toMatch(/<b:includable id="postTitle" var="post">/);
      expect(content).toMatch(/<b:includable id="status-message">/);
      expect(content).toMatch(/<b:includable id="postPagination">/);
    });

    it('declares defensive empty includables and Contempo engine bodies (comparison rec. 1)', async () => {
      const { xml } = await generateTheme({ sha: SHA, write: false });
      const blogWidget = xml.match(/<b:widget\b[^>]*\bid="Blog1"[\s\S]*?<\/b:widget>/);
      expect(blogWidget).not.toBeNull();
      const content = blogWidget![0];

      // Includables that must stay EMPTY (declared empty rather than omitted).
      const expectedEmpty = [
        'inlineAd',
        'postJumpLink',
        'feedLinks',
        'feedLinksBody',
        'nextPageLink',
        'previousPageLink',
        'homePageLink',
        'postCommentsLink',
        'postFooterAuthorProfile',
        'aboutPostAuthor',
        'postShareButtons'
      ];

      for (const id of expectedEmpty) {
        expect(content, `Blog1 must declare defensive empty includable '${id}'`).toMatch(new RegExp(`<b:includable id="${id}"\\s*\\/>`));
      }

      // Comment machinery ported from Contempo: declared with REAL bodies so the
      // super.main dispatch chain executes instead of silently rendering nothing.
      const expectedEngineBodies = [
        'commentPicker',
        'addComments',
        'commentAuthorAvatar',
        'commentDeleteIcon',
        'commentsTitle',
        'commentList',
        'commentItem',
        'commentForm',
        'commentFormIframeSrc',
        'threadedCommentJs'
      ];

      for (const id of expectedEngineBodies) {
        expect(content, `Blog1 must declare engine includable '${id}' with a body`).toMatch(new RegExp(`<b:includable id="${id}"(?:\\s+var="[^"]*")?>[\\s\\S]+?<\\/b:includable>`));
      }

      // Remaining Contempo elements that were previously missing entirely.
      const expectedDeclared = [
        'headerByline',
        'snippetedPostByline',
        'commentsLink',
        'defaultAdUnit',
        'postFooterJumpLink',
        'iframeComments',
        'postMeta'
      ];
      for (const id of expectedDeclared) {
        expect(content, `Blog1 must declare includable '${id}'`).toMatch(new RegExp(`<b:includable id="${id}"[\\s>]`));
      }
    });

    it('carries Contempo-complete widget-settings and Attribution (comparison rec. 2)', async () => {
      const { xml } = await generateTheme({ sha: SHA, write: false });
      const blogWidget = xml.match(/<b:widget\b[^>]*\bid="Blog1"[\s\S]*?<\/b:widget>/);
      expect(blogWidget).not.toBeNull();
      const content = blogWidget![0];
      const expectedSettings = [
        'showDateHeader',
        'style.textcolor',
        'showShareButtons',
        'showCommentLink',
        'style.urlcolor',
        'showAuthor',
        'style.linkcolor',
        'style.unittype',
        'style.bgcolor',
        'timestampLabel',
        'reactionsLabel',
        'showAuthorProfile',
        'style.layout',
        'showLabels',
        'showLocation',
        'postLabelsLabel',
        'showTimestamp',
        'postsPerAd',
        'showBacklinks',
        'style.bordercolor',
        'showInlineAds',
        'showReactions'
      ];
      for (const setting of expectedSettings) {
        expect(content, `Blog1 must declare widget-setting '${setting}'`).toContain(`<b:widget-setting name="${setting}">`);
      }
      const attribution = xml.match(/<b:widget\b[^>]*\bid="Attribution1"[^>]*>/);
      expect(attribution, 'Footer must declare the Attribution widget').not.toBeNull();
      expect(attribution![0]).toContain('version="2"');
    });
  });

  describe('Technical SEO Titles, Retention Discovery, and Service Funnel Contracts', () => {
    it('splits <title> for posts (snippet-capped) and static pages (brand-suffixed) with zero b:else hazards', async () => {
      const { xml } = await generateTheme({ sha: SHA, write: false });
      const titleBlock = xml.match(/<title>([\s\S]*?)<\/title>/)?.[1] ?? '';
      expect(titleBlock).toContain('cond="data:view.isPost"');
      expect(titleBlock).toContain('snippet(data:view.title, {length: 60, links: false, linebreaks: false, ellipsis: false})');
      expect(titleBlock).toContain('cond="data:view.isPage"');
      expect(titleBlock).toMatch(/<b:if cond="data:view\.isPage">\s*<data:view\.title\.escaped\/>\s*\|\s*<data:blog\.title\.escaped\/>\s*<\/b:if>/);
      expect(titleBlock).not.toContain('data:view.isPost or data:view.isPage');
    });

    it('renders non-empty server-side Recent Publications fallback on single-item views in desktop sidebar and mobile drawer', async () => {
      const { xml } = await generateTheme({ sha: SHA, write: false });
      const fallbackBlocks = xml.match(/cond="data:view\.isSingleItem or not data:widgets\.Blog\.first\.posts"/g) ?? [];
      expect(fallbackBlocks.length).toBe(2);
      expect(xml).toContain('sidebar-recent-fallback');
      expect(xml).toContain('sidebar-archive-link');
      expect(xml).toContain('ledger_recent_posts_v2');
    });

    it('renders postRelated discovery section strictly on posts with real label hubs, archive, RSS, Follow, and services links', async () => {
      const { xml } = await generateTheme({ sha: SHA, write: false });
      const blogWidget = xml.match(/<b:widget\b[^>]*\bid="Blog1"[\s\S]*?<\/b:widget>/)?.[0] ?? '';
      expect(blogWidget).toContain('<b:include name="postRelated" data="post"/>');
      expect(blogWidget).toContain('<b:includable id="postRelated" var="post">');
      expect(blogWidget).toContain('class="related post-related-section"');
      expect(blogWidget).toContain('class="related-posts-grid"');
      expect(blogWidget).toContain('expr:href="data:label.url"');
      expect(blogWidget).toContain('p/archive.html');
      expect(blogWidget).toContain('feeds/posts/default');
      expect(blogWidget).toContain('https://www.blogger.com/followers/follow/5972841034338492159');
    });

    it('provides natural conversion pathways to https://redwan.work/services across CTA, sidebar, drawer, and footer', async () => {
      const { xml } = await generateTheme({ sha: SHA, write: false });
      const ctaWidget = xml.match(/<b:widget\b[^>]*\bid="HTML2"[\s\S]*?<\/b:widget>/)?.[0] ?? '';
      const footerWidget = xml.match(/<b:widget\b[^>]*\bid="HTML3"[\s\S]*?<\/b:widget>/)?.[0] ?? '';
      const sidebarAside = xml.match(/<aside\b[^>]*class="desktop-sidebar"[\s\S]*?<\/aside>/)?.[0] ?? '';
      const mobileDrawer = xml.match(/<nav\b[^>]*id="mobile-drawer"[\s\S]*?<\/nav>/)?.[0] ?? '';

      expect(ctaWidget).toContain('https://redwan.work/services');
      expect(ctaWidget).toContain('https://cal.com/redwancse');
      expect(sidebarAside).toContain('https://redwan.work/services');
      expect(mobileDrawer).toContain('https://redwan.work/services');
      expect(footerWidget).toContain('https://redwan.work/services');
    });
  });
});
