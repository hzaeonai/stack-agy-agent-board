import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { App } from '@modelcontextprotocol/ext-apps';
import * as Dialog from '@radix-ui/react-dialog';
import { ArrowLeft, Copy, MessageSquare, X } from 'lucide-react';
import { FilePreview, type FileTarget } from './FilePreview';
import { MarkdownText } from './ResultText';
import type { T } from './i18n';

export type ReaderContent = { kind: 'reply'; text: string; title: string; truncated?: boolean }
  | { kind: 'file'; target: FileTarget };

export function TaskReader({ app, id, content, t, copy, onClose, restoreFocus }: {
  app: App; id: string; content: ReaderContent; t: T; copy: (value: string) => void;
  onClose: () => void; restoreFocus: () => void;
}) {
  const [replyFile, setReplyFile] = useState<FileTarget | null>(null);
  const replyLink = useRef<HTMLButtonElement | null>(null);
  const replyScroll = useRef<HTMLDivElement>(null);
  const replyOffset = useRef(0);
  const file = content.kind === 'file' ? content.target : replyFile;
  const openReplyFile = useCallback((target: FileTarget, trigger: HTMLButtonElement) => {
    replyLink.current = trigger;
    replyOffset.current = replyScroll.current?.scrollTop ?? 0;
    setReplyFile(target);
  }, []);

  useLayoutEffect(() => {
    if (replyFile || !replyLink.current) return;
    if (replyScroll.current) replyScroll.current.scrollTop = replyOffset.current;
    replyLink.current.focus({ preventScroll: true });
    replyLink.current = null;
  }, [replyFile]);

  return <Dialog.Root open onOpenChange={open => { if (!open) onClose(); }}>
    <Dialog.Portal>
      <Dialog.Overlay className="reader-overlay"/>
      <Dialog.Content className="result-reader" aria-describedby={undefined}
        onOpenAutoFocus={event => {
          event.preventDefault();
          if (content.kind === 'reply') replyScroll.current?.focus({ preventScroll: true });
        }}
        onCloseAutoFocus={event => { event.preventDefault(); restoreFocus(); }}
        onEscapeKeyDown={event => {
          if (replyFile) { event.preventDefault(); setReplyFile(null); }
        }}>
        {content.kind === 'reply' && <>
          {!replyFile && <div className="reader-header">
            <button type="button" className="btn icon" onClick={onClose} title="返回任务" aria-label="返回任务"><ArrowLeft size={17}/></button>
            <div className="reader-heading">
              <Dialog.Title><MessageSquare size={16}/>{t('tab_final')}</Dialog.Title>
              <p title={content.title}>{content.title}</p>
            </div>
            <button type="button" className="btn icon" onClick={() => copy(content.text)} title={t('copyReply')} aria-label={t('copyReply')}><Copy size={15}/></button>
            <Dialog.Close className="btn icon" title={t('close')} aria-label={t('close')}><X size={17}/></Dialog.Close>
          </div>}
          <div ref={replyScroll} className="dialog-scroll" hidden={Boolean(replyFile)} role="region" aria-label={t('tab_final')} tabIndex={0}>
            {content.truncated && <p className="warning">{t('clipNotice')}</p>}
            <MarkdownText text={content.text} openFile={openReplyFile}/>
          </div>
        </>}
        {file && <FilePreview app={app} id={id} target={file} t={t} copy={copy}
          onBack={replyFile ? () => setReplyFile(null) : onClose}
          backLabel={replyFile ? t('backToReply') : '返回任务'}/>}
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
