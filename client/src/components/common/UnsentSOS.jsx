import React, { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Phone, RefreshCw } from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { useLang } from '../../context/LangContext';
import { apiFetch } from '../../lib/api';
import { broadcastSOSEvent } from '../../lib/broadcast';
import { getUnsentSOS, removeUnsentSOS, sendUnsentSOS, QUEUE_CHANGED, RETRY_EVERY_MS, SOS_SENT } from '../../lib/sosQueue';
import { Toast } from '../ui';

export const Call112Button = ({ className = '' }) => {
  const { t } = useLang();
  return (
    <a
      href="tel:112"
      className={`inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded bg-[#B42318] hover:bg-[#91180F] text-white text-sm font-bold ${className}`}
    >
      <Phone className="w-4 h-4" />
      {t('sos.call112')}
    </a>
  );
};

/** This account's SOS that the server has not confirmed, always up to date. */
export const useUnsentSOS = () => {
  const { user } = useAuth();
  const userId = user?.id;
  const [items, setItems] = useState([]);
  useEffect(() => {
    const refresh = () => setItems(userId ? getUnsentSOS(userId) : []);
    refresh();
    window.addEventListener(QUEUE_CHANGED, refresh);
    window.addEventListener('storage', refresh); // another tab
    return () => {
      window.removeEventListener(QUEUE_CHANGED, refresh);
      window.removeEventListener('storage', refresh);
    };
  }, [userId]);
  return items;
};

/**
 * Stays on every screen while this account has an SOS the server has not confirmed.
 * Also does the sending: at once, when the internet comes back, and every 30 seconds.
 */
export const UnsentSOS = () => {
  const { user } = useAuth();
  const { t, formatTime } = useLang();
  const userId = user?.id;
  const items = useUnsentSOS();
  const [sending, setSending] = useState(false);
  const [toast, setToast] = useState(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const waiting = items.length > 0;
  useEffect(() => {
    if (!userId || !waiting) return undefined;
    const retry = () => sendUnsentSOS({ userId, send: apiFetch });
    retry();
    window.addEventListener('online', retry);
    const timer = setInterval(retry, RETRY_EVERY_MS);
    return () => {
      window.removeEventListener('online', retry);
      clearInterval(timer);
    };
  }, [userId, waiting]);

  // Only now, with an SOS number from the server, may the app say "sent"
  useEffect(() => {
    const onSent = async ({ detail }) => {
      broadcastSOSEvent({ type: 'NEW_SOS', sos: detail.sos });
      setToast({ title: t('sos.sentTitle', { id: detail.sos.id }), message: t('sos.sentLater'), type: 'success' });
      if ((await detail.photo) === false && mounted.current) {
        setToast({ title: t('sos.sentTitle', { id: detail.sos.id }), message: t('sos.photoNotSaved'), type: 'high' });
      }
    };
    window.addEventListener(SOS_SENT, onSent);
    return () => window.removeEventListener(SOS_SENT, onSent);
  }, [t]);

  const tryNow = async () => {
    setSending(true);
    await sendUnsentSOS({ userId, send: apiFetch, includeRefused: true });
    if (mounted.current) setSending(false);
  };

  const discard = (requestId) => {
    if (window.confirm(t('sos.deleteUnsentConfirm'))) removeUnsentSOS(requestId);
  };

  return (
    <>
      {items.map((item) => (
        <section
          key={item.payload.client_request_id}
          role="alert"
          className="bg-[#FDF2F2] border-b-2 border-[#B42318] px-4 py-3 text-[#7A271A]"
        >
          <div className="max-w-7xl mx-auto flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-start gap-2.5">
              <AlertTriangle className="w-5 h-5 shrink-0 mt-0.5 text-[#B42318]" />
              <div className="text-xs space-y-0.5">
                <p className="text-base font-bold text-[#B42318]">{t('sos.notSentTitle')}</p>
                <p>{t('sos.notSentBody')}</p>
                <p>
                  {item.refused
                    ? `${t('sos.notSentRefused')} ${item.refused}`
                    : t('sos.notSentRetrying', { time: formatTime ? formatTime(item.queuedAt) : new Date(item.queuedAt).toLocaleTimeString() })}
                </p>
                {item.photoLeftOut && <p>{t('sos.photoLeftOut')}</p>}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <Call112Button />
              <button
                type="button"
                onClick={tryNow}
                disabled={sending}
                className="inline-flex items-center gap-1.5 px-3 py-2.5 rounded border border-[#B42318] text-[#B42318] text-xs font-semibold disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${sending ? 'animate-spin' : ''}`} />
                {t('sos.tryAgainNow')}
              </button>
              <button
                type="button"
                onClick={() => discard(item.payload.client_request_id)}
                className="text-xs underline px-1 py-2.5"
              >
                {t('sos.deleteUnsent')}
              </button>
            </div>
          </div>
        </section>
      ))}

      {toast && (
        <div className="fixed bottom-20 md:bottom-6 right-6 z-50 animate-in fade-in max-w-sm">
          <Toast {...toast} onClose={() => setToast(null)} />
        </div>
      )}
    </>
  );
};

export default UnsentSOS;
