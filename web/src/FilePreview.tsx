import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { App } from '@modelcontextprotocol/ext-apps';
import * as Dialog from '@radix-ui/react-dialog';
import { ArrowLeft, Copy, FileText, X } from 'lucide-react';
import { MarkdownText } from './ResultText';
import { callTool } from './rpc';
import type { T } from './i18n';

export type FileTarget = { path: string; replyLink?: true };
type Preview = ({ text: string; truncated: boolean } | { error: 'unavailable' | 'outside' | 'unsupported' })
  & { path?: string; line?: number };
const markdownModes = ['previewRendered', 'previewSource'] as const;

export function FilePreview({ app, id, target, t, copy, onBack }: {
  app: App; id: string; target: FileTarget; t: T; copy: (path: string) => void; onBack?: () => void;
}) {
  const [preview, setPreview] = useState<Preview | null>(null);
  const [mode, setMode] = useState<(typeof markdownModes)[number]>('previewRendered');
  const scroll = useRef<HTMLDivElement>(null);
  const lineRef = useRef<HTMLSpanElement>(null);
  const path = preview?.path ?? target.path;
  const line = preview?.line;
  const isMarkdown = /\.(md|markdown)$/i.test(path);
  const source = !isMarkdown || mode === 'previewSource';
  useEffect(() => {
    let active = true;
    void callTool<Preview>(app, 'app_preview_file', { id, ...target }).then(
      (result) => { if (active) setPreview(result); },
      () => { if (active) setPreview({ error: 'unavailable' }); },
    );
    return () => { active = false; };
  }, [app, id, target]);
  useLayoutEffect(() => { scroll.current?.focus({ preventScroll: true }); }, []);
  useLayoutEffect(() => {
    if (source) lineRef.current?.scrollIntoView({ block: 'center' });
  }, [source, preview]);

  const errorText = preview && 'error' in preview
    ? t(preview.error === 'outside' ? 'previewOutside' : preview.error === 'unsupported' ? 'previewUnsupported' : 'previewUnavailable')
    : '';
  const text = preview && 'text' in preview ? preview.text : '';
  const lines = line && text ? text.split('\n') : [];
  const hasLine = line !== undefined && line <= lines.length;
  return <>
    <div className="reader-header">
      {onBack && <button type="button" className="btn icon" title={t('backToReply')} aria-label={t('backToReply')} onClick={onBack}><ArrowLeft size={17}/></button>}
      <div className="reader-heading">
        <Dialog.Title><FileText size={16}/>{t('previewFile')}</Dialog.Title>
        <p title={path}>{path}</p>
      </div>
      <button type="button" className="btn icon" title={t('copyPath')} aria-label={t('copyPath')} onClick={() => copy(path)}><Copy size={15}/></button>
      <Dialog.Close className="btn icon" title={t('close')} aria-label={t('close')}><X size={17}/></Dialog.Close>
    </div>
    {preview && 'text' in preview && (isMarkdown || line) && <div className="file-preview-toolbar">
      {isMarkdown && <div className="info-selector" role="group" aria-label={t('previewMode')}>
        {markdownModes.map(nextMode => <button key={nextMode} type="button"
          className={mode === nextMode ? 'on' : ''} aria-pressed={mode === nextMode}
          onClick={() => {
            if (mode === nextMode) return;
            setMode(nextMode);
            if (scroll.current) scroll.current.scrollTop = 0;
          }}>{t(nextMode)}</button>)}
      </div>}
      {line && (hasLine ? <button type="button" className="btn subtle line-link" onClick={() => {
        if (source) lineRef.current?.scrollIntoView({ block: 'center' });
        else setMode('previewSource');
      }}>{t('previewLine', { n: line })}</button> : <span className="muted">{t('previewLineOutside', { n: line })}</span>)}
    </div>}
    <div ref={scroll} className="dialog-scroll" role="region" aria-label={t('previewFile')} tabIndex={0}>
      {!preview ? <p role="status">{t('loading')}</p> : 'text' in preview ? <>
        {preview.truncated && <p className="warning">{t('previewTruncated')}</p>}
        {!text ? <p className="muted">{t('previewEmpty')}</p> : !source ? <MarkdownText text={text}/>
          : <pre className="mono file-preview">{hasLine ? <>
            {lines.slice(0, line - 1).join('\n')}{line > 1 && '\n'}
            <span ref={lineRef} className="file-target-line" data-line={line}>{lines[line - 1]}</span>
            {line < lines.length && '\n'}{lines.slice(line).join('\n')}
          </> : text}</pre>}
      </> : <p className="warning" role="status">{errorText}</p>}
    </div>
  </>;
}
