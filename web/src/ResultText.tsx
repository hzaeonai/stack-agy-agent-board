import { useMemo } from 'react';
import { Maximize2 } from 'lucide-react';
import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { FileTarget } from './FilePreview';
import type { T } from './i18n';

type OpenFile = (target: FileTarget, trigger: HTMLButtonElement) => void;

export function MarkdownText({ text, openFile }: { text: string; openFile?: OpenFile }) {
  const components = useMemo<Components>(() => ({
    img: ({ alt }) => <span>{alt || ''}</span>,
    a: ({ href, children }) => {
      if (openFile && href?.startsWith('/') && !href.startsWith('//')) {
        return <button type="button" className="inline-link" onClick={event => openFile({ path: href, replyLink: true }, event.currentTarget)}>{children}</button>;
      }
      return /^https?:\/\//i.test(href || '') ? <a href={href} target="_blank" rel="noreferrer">{children}</a> : <span>{children}</span>;
    }
  }), [openFile]);
  return <article className="markdown"><Markdown remarkPlugins={[remarkGfm]} skipHtml components={components}>{text}</Markdown></article>;
}

export function ResultText({ text, truncated, t, openFile, openReply }: {
  text: string; truncated?: boolean; t: T; openFile: OpenFile; openReply: (trigger: HTMLButtonElement) => void;
}) {
  const long = text.length > 360 || text.split('\n').length > 7;
  const lead = text.split(/\n\s*\n/)[0];
  const summary = lead.length > 360 ? lead.slice(0, 360) + '…' : lead;
  const readLabel = truncated ? t('readMore') : t('fullReply');
  return <>
    <MarkdownText text={long ? summary : text} openFile={openFile}/>
    <button type="button" className={long ? 'result-open' : 'link result-expand'} aria-label={readLabel} aria-haspopup="dialog"
      onClick={event => openReply(event.currentTarget)}>
      <Maximize2 size={13}/>{long ? readLabel : t('openResult')}
    </button>
  </>;
}
