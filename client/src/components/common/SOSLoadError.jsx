import React from 'react';
import { AlertTriangle } from 'lucide-react';
import { useLang } from '../../context/LangContext';

/** Shown when the SOS list could not be read, so an empty screen never looks like "no emergencies". */
export const SOSLoadError = ({ error, onRetry }) => {
  const { t } = useLang();
  if (!error) return null;
  return (
    <div
      role="alert"
      className="p-3 rounded-md border border-[#F8D2D0] bg-[#FDF2F2] text-[#B42318] text-xs flex items-center justify-between gap-3"
    >
      <span className="flex items-start gap-2">
        <AlertTriangle className="w-4 h-4 shrink-0" />
        <span>
          <strong>{t('sos.listLoadFailed')}</strong> {error}
        </span>
      </span>
      {onRetry && (
        <button type="button" onClick={onRetry} className="shrink-0 underline font-semibold">
          {t('sos.tryAgainNow')}
        </button>
      )}
    </div>
  );
};

export default SOSLoadError;
