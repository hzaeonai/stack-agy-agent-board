import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { App } from '@modelcontextprotocol/ext-apps';
import * as Dialog from '@radix-ui/react-dialog';
import { ArrowLeft, ChevronRight, Copy, ExternalLink, FileCode, FileText, Folder, Image as ImageIcon, Maximize2, Minimize2, X } from 'lucide-react';
import { MarkdownText } from './ResultText';
import { callTool, openFileInHostPane } from './rpc';
import type { T } from './i18n';

export type FileTarget = { path: string; replyLink?: true };

type DirEntry = {
  name: string;
  path: string;
  isDir: boolean;
  isImage: boolean;
  mimeType?: string;
  sizeBytes: number;
  mtimeMs: number;
};

type Preview = (
  | { kind?: 'text'; text: string; truncated: boolean; sizeBytes?: number }
  | { kind: 'image'; mimeType: string; dataUrl: string; sizeBytes: number }
  | { kind: 'directory'; totalCount: number; entries: DirEntry[]; truncated: boolean }
  | { error: 'unavailable' | 'outside' | 'unsupported' | 'too_large'; sizeBytes?: number; mimeType?: string }
) & { path?: string; line?: number };

const markdownModes = ['previewRendered', 'previewSource'] as const;

function fmtBytes(n?: number) {
  if (!Number.isFinite(n) || (n ?? 0) < 0) return '';
  const bytes = Number(n);
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function fmtMimeBadge(mime?: string) {
  if (!mime) return 'IMG';
  const sub = mime.split('/')[1] || mime;
  return sub.replace(/\+xml$/i, '').replace(/^x-/i, '').toUpperCase();
}

export function FilePreview({ app, id, target, t, copy, onBack, backLabel }: {
  app: App; id: string; target: FileTarget; t: T; copy: (path: string) => void; onBack?: () => void; backLabel?: string;
}) {
  const [history, setHistory] = useState<FileTarget[]>([target]);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [mode, setMode] = useState<(typeof markdownModes)[number]>('previewRendered');
  const [zoomActual, setZoomActual] = useState(false);
  const [imgDim, setImgDim] = useState<{ w: number; h: number } | null>(null);
  const [hostOpenHint, setHostOpenHint] = useState<'idle' | 'unsupported'>('idle');
  const scroll = useRef<HTMLDivElement>(null);
  const lineRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    setHistory([target]);
  }, [target]);

  const currentTarget = history[history.length - 1] ?? target;
  const currentPath = preview?.path ?? currentTarget.path;
  const line = preview?.line;
  const isImage = Boolean(preview && 'kind' in preview && preview.kind === 'image');
  const isDir = Boolean(preview && 'kind' in preview && preview.kind === 'directory');
  const isMarkdown = !isImage && !isDir && /\.(md|markdown)$/i.test(currentPath);
  const source = !isMarkdown || mode === 'previewSource';

  useEffect(() => {
    let active = true;
    setPreview(null);
    setZoomActual(false);
    setImgDim(null);
    void callTool<Preview>(app, 'app_preview_file', { id, ...currentTarget }).then(
      (result) => { if (active) setPreview(result); },
      () => { if (active) setPreview({ error: 'unavailable' }); },
    );
    return () => { active = false; };
  }, [app, id, currentTarget]);

  useLayoutEffect(() => { scroll.current?.focus({ preventScroll: true }); }, [currentTarget]);
  useLayoutEffect(() => {
    if (source) lineRef.current?.scrollIntoView({ block: 'center' });
  }, [source, preview]);

  const canGoBack = history.length > 1 || Boolean(onBack);
  const handleBack = () => {
    if (history.length > 1) {
      setHistory((prev) => prev.slice(0, -1));
    } else {
      onBack?.();
    }
  };

  const openEntry = (entry: DirEntry) => {
    setHistory((prev) => [...prev, { path: entry.path, replyLink: currentTarget.replyLink }]);
  };

  const errorText = preview && 'error' in preview
    ? (preview.error === 'too_large'
      ? `图片体积过大（${fmtBytes(preview.sizeBytes)}），超出 8 MB 在线预览限制，请复制路径在本地打开。`
      : t(preview.error === 'outside' ? 'previewOutside' : preview.error === 'unsupported' ? 'previewUnsupported' : 'previewUnavailable'))
    : '';

  const text = preview && 'text' in preview ? preview.text : '';
  const lines = line && text ? text.split('\n') : [];
  const hasLine = line !== undefined && line <= lines.length;

  const HeaderIcon = isImage ? ImageIcon : isDir ? Folder : FileText;
  const headerTitle = isImage ? '图片预览' : isDir ? '目录浏览' : t('previewFile');

  return <>
    <div className="reader-header">
      {canGoBack && (
        <button type="button" className="btn icon" title={history.length > 1 ? '返回上级目录' : (backLabel || t('backToReply'))}
          aria-label={history.length > 1 ? '返回上级目录' : (backLabel || t('backToReply'))} onClick={handleBack}>
          <ArrowLeft size={17}/>
        </button>
      )}
      <div className="reader-heading">
        <Dialog.Title><HeaderIcon size={16}/>{headerTitle}</Dialog.Title>
        <p className="preview-path-line" title={currentPath} onClick={() => copy(currentPath)}>{currentPath}</p>
      </div>
      {!isDir && (currentPath.startsWith('/') || /^[A-Za-z]:[\\/]/.test(currentPath)) && (
        <button
          type="button"
          className="btn icon"
          title={hostOpenHint === 'unsupported' ? '当前视图不支持宿主侧栏打开' : '在宿主侧栏打开文件'}
          aria-label="在宿主侧栏打开文件"
          onClick={() => {
            void openFileInHostPane(app, currentPath).then((ok) => {
              setHostOpenHint(ok ? 'idle' : 'unsupported');
            });
          }}
        >
          <ExternalLink size={15}/>
        </button>
      )}
      <button type="button" className="btn icon" title={t('copyPath')} aria-label={t('copyPath')} onClick={() => copy(currentPath)}><Copy size={15}/></button>
      <Dialog.Close className="btn icon" title={t('close')} aria-label={t('close')}><X size={17}/></Dialog.Close>
    </div>

    {preview && 'kind' in preview && preview.kind === 'image' && (
      <div className="file-preview-toolbar image-toolbar">
        <div className="image-meta-chips">
          <span className="meta-pill">{fmtMimeBadge(preview.mimeType)}</span>
          {imgDim && <span className="meta-pill">{imgDim.w} × {imgDim.h}</span>}
          <span className="meta-pill">{fmtBytes(preview.sizeBytes)}</span>
        </div>
        <button type="button" className="btn small subtle" onClick={() => setZoomActual((v) => !v)}>
          {zoomActual ? <><Minimize2 size={13}/>适应窗口</> : <><Maximize2 size={13}/>100% 原图</>}
        </button>
      </div>
    )}

    {preview && 'kind' in preview && preview.kind === 'directory' && (
      <div className="file-preview-toolbar dir-toolbar">
        <span className="dir-summary">
          共 {preview.totalCount} 项
          {preview.entries.filter((e) => e.isDir).length > 0 && ` · ${preview.entries.filter((e) => e.isDir).length} 个目录`}
          {preview.entries.filter((e) => e.isImage).length > 0 && ` · ${preview.entries.filter((e) => e.isImage).length} 张图片`}
        </span>
        {preview.truncated && <span className="muted">仅显示前 {preview.entries.length} 项</span>}
      </div>
    )}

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

    <div ref={scroll} className="dialog-scroll" role="region" aria-label={headerTitle} tabIndex={0}>
      {!preview ? <p role="status">{t('loading')}</p> : 'kind' in preview && preview.kind === 'image' ? (
        <div className={`image-stage${zoomActual ? ' is-actual' : ''}`}>
          <img
            src={preview.dataUrl}
            alt={currentPath}
            className="preview-img"
            onClick={() => setZoomActual((v) => !v)}
            onLoad={(e) => setImgDim({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
          />
        </div>
      ) : 'kind' in preview && preview.kind === 'directory' ? (
        preview.entries.length === 0 ? (
          <div className="preview-empty-card">
            <Folder size={24}/>
            <p>该目录为空</p>
          </div>
        ) : (
          <ul className="dir-list">
            {preview.entries.map((entry) => (
              <li key={entry.path}>
                <button type="button" className="dir-row" onClick={() => openEntry(entry)}>
                  <span className={`dir-icon${entry.isDir ? ' is-dir' : entry.isImage ? ' is-img' : ''}`}>
                    {entry.isDir ? <Folder size={15}/> : entry.isImage ? <ImageIcon size={15}/> : <FileCode size={15}/>}
                  </span>
                  <span className="dir-name" title={entry.path}>{entry.name}</span>
                  <span className="dir-meta">
                    {entry.isDir ? '目录' : fmtBytes(entry.sizeBytes)}
                    <ChevronRight size={14}/>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )
      ) : 'text' in preview ? <>
        {preview.truncated && <p className="warning">{t('previewTruncated')}</p>}
        {!text ? <p className="muted">{t('previewEmpty')}</p> : !source ? <MarkdownText text={text}/>
          : <pre className="mono file-preview">{hasLine ? <>
            {lines.slice(0, line - 1).join('\n')}{line > 1 && '\n'}
            <span ref={lineRef} className="file-target-line" data-line={line}>{lines[line - 1]}</span>
            {line < lines.length && '\n'}{lines.slice(line).join('\n')}
          </> : text}</pre>}
      </> : (
        <div className="preview-empty-card">
          <FileText size={24}/>
          <p className="warning" role="status">{errorText}</p>
          <button type="button" className="btn small" onClick={() => copy(currentPath)}>
            <Copy size={13}/>{t('copyPath')}
          </button>
        </div>
      )}
    </div>
  </>;
}
