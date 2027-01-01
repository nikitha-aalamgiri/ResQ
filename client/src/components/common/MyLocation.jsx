import React from 'react';
import { LocateFixed, MapPinOff, RefreshCw } from 'lucide-react';
import { useLang } from '../../context/LangContext';

/** Says whether this phone knows where it is, and what that means for the page ("note"). */
export const MyLocationNote = ({ me, note, className = '' }) => {
  const { t } = useLang();
  const { gps, locating, locate } = me;
  const metres = Number.isFinite(gps.accuracy) ? Math.max(5, Math.round(gps.accuracy)) : null;

  if (gps.state === 'good') {
    return (
      <p role="status" className={`flex items-center gap-2 text-xs font-medium text-[#2F6146] ${className}`}>
        <LocateFixed className="w-4 h-4 shrink-0" />
        {t('sos.locationGps', { metres })}
      </p>
    );
  }
  if (locating) {
    return (
      <p role="status" className={`flex items-center gap-2 text-xs font-medium text-navy-ink ${className}`}>
        <RefreshCw className="w-4 h-4 shrink-0 animate-spin text-teal-deep" />
        {t('sos.locationFinding')}
      </p>
    );
  }
  const reason = {
    denied: t('sos.locationDenied'),
    failed: t('sos.locationFailed'),
    inaccurate: metres ? t('sos.locationInaccurate', { metres }) : t('sos.locationFailed'),
  }[gps.state];
  return (
    <div role="status" className={`p-3 rounded-md border border-[#B54708] bg-[#FEF6EE] text-xs text-[#7A2E0E] flex flex-wrap items-center justify-between gap-2 ${className}`}>
      <div className="flex items-start gap-2 min-w-0">
        <MapPinOff className="w-4 h-4 shrink-0 text-[#B54708]" />
        <div>
          <p className="font-bold">{t('location.notKnown')}</p>
          {reason && <p>{reason}</p>}
          {note && <p>{note}</p>}
        </div>
      </div>
      <button
        type="button"
        onClick={locate}
        className="inline-flex items-center gap-1.5 px-3 py-2 rounded border border-current font-semibold"
      >
        <LocateFixed className="w-3.5 h-3.5" />
        {t('sos.locationUseGps')}
      </button>
    </div>
  );
};

export default MyLocationNote;
