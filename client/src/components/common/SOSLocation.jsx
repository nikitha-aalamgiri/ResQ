import React from 'react';
import { AlertTriangle, LocateFixed, MapPin, RefreshCw } from 'lucide-react';
import { useLang } from '../../context/LangContext';
import { pinOf } from '../../lib/location';
import { Call112Button } from './UnsentSOS';

const metres = (accuracy) => Math.max(5, Math.round(accuracy));

/**
 * For the person sending an SOS: do we know where they are, and how sure is it?
 * "chosen" comes from chooseLocation(). Call 112 stays visible unless GPS works.
 * "canChoose" is true on the step that has the map and the address box.
 */
export const LocationStatus = ({ gps, chosen, canChoose = true, needed = false, onUseGps }) => {
  const { t } = useLang();

  if (chosen?.source === 'gps') {
    return (
      <p className="flex items-center gap-2 text-xs text-[#2F6146] font-medium" role="status">
        <LocateFixed className="w-4 h-4 shrink-0" />
        {t('sos.locationGps', { metres: metres(gps.accuracy) })}
      </p>
    );
  }

  const tryGps = gps.state !== 'locating' && (
    <button
      type="button"
      onClick={onUseGps}
      className="inline-flex items-center gap-1.5 px-3 py-2.5 rounded border border-current text-xs font-semibold"
    >
      <RefreshCw className="w-3.5 h-3.5" />
      {t('sos.locationUseGps')}
    </button>
  );

  if (chosen?.source === 'user') {
    return (
      <div className="p-3 rounded-md bg-[#F0F7F7] border border-[#C4DCDE] text-xs text-navy-ink space-y-2" role="status">
        <p className="flex items-start gap-2 font-medium">
          <MapPin className="w-4 h-4 shrink-0 text-teal-deep" />
          {t('sos.locationByUser')}
        </p>
        <div className="flex flex-wrap gap-2">
          <Call112Button />
          {tryGps}
        </div>
      </div>
    );
  }

  // Still looking, and nobody has asked for the location yet: no alarm
  if (gps.state === 'locating' && !needed) {
    return (
      <div className="p-3 rounded-md bg-surface border border-app-border text-xs text-navy-ink space-y-2" role="status">
        <p className="flex items-center gap-2 font-semibold">
          <RefreshCw className="w-4 h-4 shrink-0 animate-spin text-teal-deep" />
          {t('sos.locationFinding')}
        </p>
        <p>{t(chosen ? 'sos.locationWordsOnly' : 'sos.locationFindingHelp')}</p>
        <Call112Button />
      </div>
    );
  }

  const reason = {
    denied: t('sos.locationDenied'),
    failed: t('sos.locationFailed'),
    locating: t('sos.locationFinding'),
    inaccurate: Number.isFinite(gps.accuracy)
      ? t('sos.locationInaccurate', { metres: metres(gps.accuracy) })
      : t('sos.locationFailed'),
  }[gps.state];

  return (
    <div className="p-3 rounded-md bg-[#FEF6EE] border-2 border-[#B54708] text-xs text-[#7A2E0E] space-y-2" role="alert">
      <p className="flex items-center gap-2 text-sm font-bold text-[#B54708]">
        <AlertTriangle className="w-5 h-5 shrink-0" />
        {t('sos.locationNotConfirmed')}
      </p>
      {needed && !chosen && <p className="font-bold">{t('sos.locationNeeded')}</p>}
      <p>{reason}</p>
      {chosen && <p>{t('sos.locationWordsOnly')}</p>}
      <p className="font-semibold">{t(canChoose ? 'sos.locationAsk' : 'sos.locationAskLater')}</p>
      <div className="flex flex-wrap gap-2">
        <Call112Button />
        {tryGps}
      </div>
    </div>
  );
};

/** For rescuers and admins: how was the place of this saved SOS found, so how sure is it? */
export const LocationSource = ({ sos, className = '' }) => {
  const { t } = useLang();
  if (!sos) return null;
  if (pinOf(sos)) {
    const [Icon, key, colour] = {
      gps: [LocateFixed, 'sos.locationSourceGps', 'text-[#2F6146]'],
      pin: [MapPin, 'sos.locationSourcePin', 'text-navy-ink'],
    }[sos.location_source] || [MapPin, 'sos.locationSourceUnknown', 'text-muted-text'];
    return (
      <span className={`inline-flex items-center gap-1 text-[11px] font-semibold ${colour} ${className}`}>
        <Icon className="w-3.5 h-3.5 shrink-0" />
        {t(key)}
      </span>
    );
  }
  return (
    <span className={`inline-flex items-center gap-1 text-[11px] font-bold text-[#B54708] ${className}`}>
      <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
      {t('sos.locationOnlyWords')}
    </span>
  );
};

export default LocationStatus;
