import { defineConfig } from 'astro/config';
import { unified } from '@astrojs/markdown-remark';
import starlight from '@astrojs/starlight';
import starlightLinksValidator from 'starlight-links-validator';
import {
  remarkRelativeMdLinks,
  starlightPreset,
} from '@syntax-syllogism/docs-theme';

const BASE = '/mk/docs';

export default defineConfig({
  site: 'https://syntax-syllogism.com',
  base: BASE,
  outDir: './dist',
  trailingSlash: 'always',
  markdown: {
    processor: unified({
      remarkPlugins: [[remarkRelativeMdLinks, { base: BASE, docsRoot: '../docs' }]],
    }),
  },
  integrations: [
    starlight({
      ...starlightPreset({
        title: 'MK',
        base: BASE,
        toolSlug: 'mk',
        publicRepo: 'Syntax-Syllogism/MK',
        accent: 'pink',
        llmsTxt: {
          summary:
            'MK is a localhost Kanban board that uses your filesystem as its database: each task is a plain Markdown file.',
          intro:
            'Agents editing tasks can start with "Task files" for the frontmatter fields MK reads, and "Command line" for the mk command.',
        },
      }),
      sidebar: [
        {
          label: 'Start here',
          items: ['index', 'getting-started'],
        },
        {
          label: 'Guides',
          items: ['web-ui', 'terminal-ui', 'columns', 'dependencies', 'git-workflow'],
        },
        {
          label: 'Reference',
          items: ['cli', 'task-files', 'http-api'],
        },
        {
          label: 'Contributing',
          items: ['development', 'board-store', 'docs-site'],
        },
      ],
    }),
    starlightLinksValidator(),
  ],
});
