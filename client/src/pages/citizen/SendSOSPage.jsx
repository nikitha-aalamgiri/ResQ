import React, { useState, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../../context/AuthContext';
import { useLang } from '../../context/LangContext';
import { apiFetch } from '../../lib/api';
import { Card, CardHeader, CardTitle, CardDescription, CardContent, Badge, Button, Input, Toast, PhotoPicker } from '../../components/ui';
import {
  AlertTriangle,
  LifeBuoy,
  HeartPulse,
  Droplets,
  Building2,
  UserX,
  ChevronRight,
  ChevronLeft,
  Plus,
  Minus,
  Camera,
  X,
  MapPin,
  CheckCircle2,
  ShieldAlert,
  ArrowRight,
  Radio,
  MessageSquare
} from 'lucide-react';
import { Circle, MapContainer, Marker, useMapEvents } from 'react-leaflet';
import 'leaflet/dist/leaflet.css';
import { ResQTileLayer, HYDERABAD_CENTER } from '../../lib/mapConfig';
import { chooseLocation, locationFields, watchGps } from '../../lib/location';
import { createSOSIcon } from '../../components/map/mapIcons';
import { generateSmsLink } from '../../lib/offlineStore';
import { newRequestId, submitSOS, SOS_SENT } from '../../lib/sosQueue';
import { shrinkPhoto } from '../../lib/photo';
import { Call112Button } from '../../components/common/UnsentSOS';
import { LocationStatus } from '../../components/common/SOSLocation';

// The pin. It exists only when there is a real place to show.
function LocationPin({ position, isGps, onPlace }) {
  const map = useMapEvents({
    click(e) {
      onPlace([e.latlng.lat, e.latlng.lng]);
      // The first tap is on a map of the whole city. Move closer, so the pin can be corrected.
      if (map.getZoom() < 16) map.setView(e.latlng, 16);
    },
  });

  // The map follows GPS, but never moves away from a pin the person is placing
  const [lat, lng] = (isGps && position) || [];
  useEffect(() => {
    if (lat !== undefined) map.setView([lat, lng], Math.max(map.getZoom(), 15));
  }, [map, lat, lng]);

  if (!position) return null;
  return (
    <Marker
      draggable={true}
      eventHandlers={{
        dragend(e) {
          const moved = e.target.getLatLng();
          onPlace([moved.lat, moved.lng]);
        },
      }}
      position={position}
      icon={createSOSIcon('critical')}
    />
  );
}

// 6 Emergency Types per Mockup
const EMERGENCY_TYPES = [
  {
    id: 'trapped',
    title: "I'm trapped",
    desc: 'Surrounded by rising water / on terrace or roof',
    icon: AlertTriangle,
    priorityHint: 'Critical Priority',
  },
  {
    id: 'evacuation',
    title: 'Need evacuation',
    desc: 'Safe for now, but water is breaching property',
    icon: LifeBuoy,
    priorityHint: 'High Priority',
  },
  {
    id: 'medical',
    title: 'Medical help',
    desc: 'Injury, chronic illness, infant, or dialysis needed',
    icon: HeartPulse,
    priorityHint: 'Critical / High',
  },
  {
    id: 'food_water',
    title: 'Food / Water',
    desc: 'Stranded without drinking water or dry rations',
    icon: Droplets,
    priorityHint: 'Medium Priority',
  },
  {
    id: 'shelter',
    title: 'Need shelter',
    desc: 'House uninhabitable, require transport to camp',
    icon: Building2,
    priorityHint: 'Medium Priority',
  },
  {
    id: 'missing',
    title: 'Missing person',
    desc: 'Separated family member or neighbor unaccounted for',
    icon: UserX,
    priorityHint: 'High Priority',
  },
];

export const SendSOSPage = () => {
  const { user, profile } = useAuth();
  const { t } = useLang();
  const navigate = useNavigate();

  // Filled from the profile until the user types something else
  const [typedPhone, setTypedPhone] = useState(null);
  const phone = typedPhone ?? profile?.phone ?? '';
  const looksWrong = phone.trim() !== '' && !/^(91|0)?[6-9]\d{9}$/.test(phone.replace(/\D/g, ''));

  // 3-Step Stepper: 1: Type, 2: Details, 3: Confirm
  const [step, setStep] = useState(1);

  // Form State
  const [selectedType, setSelectedType] = useState('trapped');
  const [peopleCount, setPeopleCount] = useState(1);
  const [anyoneInjured, setAnyoneInjured] = useState(false);
  const [specialNeeds, setSpecialNeeds] = useState('');
  const [landmark, setLandmark] = useState('');

  // Photo Upload State
  const [photoPreview, setPhotoPreview] = useState(null);
  const [photoBase64, setPhotoBase64] = useState(null);
  const fileInputRef = useRef(null);

  // Where the person is: a good GPS fix, a pin they placed, or words they typed. Never a guess.
  const [gps, setGps] = useState({ state: 'locating', position: null, accuracy: null });
  const [gpsAttempt, setGpsAttempt] = useState(0);
  const [pin, setPin] = useState(null);
  const chosen = chooseLocation({ gps, pin, words: landmark });
  const [lat, lng] = chosen?.position || [];
  const [zone, setZone] = useState(null);
  const [locationNeeded, setLocationNeeded] = useState(false);
  const locationRef = useRef(null);

  // Submission State (Double-submit protection)
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [toast, setToast] = useState(null);
  // Set while the server has NOT confirmed this SOS: { state: 'refused' | 'kept' | 'lost', ... }
  const [notSent, setNotSent] = useState(null);
  // One ID for this SOS. Pressing the button again sends the same SOS, not a new one.
  const requestId = useRef(null);
  requestId.current ??= newRequestId();

  // Sent now, or later from the queue: open the tracking screen of the SOS the server confirmed
  useEffect(() => {
    let timer;
    const onSent = ({ detail }) => {
      if (detail.requestId !== requestId.current) return;
      setNotSent(null);
      setIsSubmitting(true); // this SOS is done, so the button stays off
      timer = setTimeout(() => navigate(`/citizen/sos/${detail.sos.id}`), 1200);
    };
    window.addEventListener(SOS_SENT, onSent);
    return () => {
      window.removeEventListener(SOS_SENT, onSent);
      clearTimeout(timer);
    };
  }, [navigate]);

  // GPS starts as soon as the page opens, so it is usually ready before step 3
  useEffect(() => watchGps(setGps), [gpsAttempt]);

  const handleUseGps = () => {
    setPin(null);
    setGpsAttempt((n) => n + 1);
  };

  // The name of the area under the pin. Only for the screen; the server works it out itself.
  useEffect(() => {
    setZone(null);
    if (lat === undefined) return undefined;
    let current = true;
    apiFetch(`/risk?lat=${lat}&lng=${lng}`).then(
      (data) => current && setZone(data),
      () => {} // the name is not important
    );
    return () => {
      current = false;
    };
  }, [lat, lng]);

  // Photo File Handling
  const handlePhotoSelect = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (!file.type.startsWith('image/')) {
      setToast({ title: 'Invalid File', message: 'Please select an image file (PNG/JPG).', type: 'critical' });
      return;
    }

    if (file.size > 8 * 1024 * 1024) {
      setToast({ title: 'File Too Large', message: 'Image must be under 8MB.', type: 'critical' });
      return;
    }

    const reader = new FileReader();
    reader.onload = () => {
      setPhotoPreview(reader.result);
      setPhotoBase64(reader.result);
    };
    reader.onerror = () => {
      setToast({ title: 'Upload Failed', message: 'Could not read image file.', type: 'critical' });
    };
    reader.readAsDataURL(file);
  };

  const removePhoto = () => {
    setPhotoPreview(null);
    setPhotoBase64(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  // Send the SOS. It counts as sent only when the server answers with an SOS number.
  const handleSendSOS = async () => {
    if (isSubmitting) return; // Double submit protection
    if (!chosen) {
      setLocationNeeded(true);
      locationRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return;
    }
    setIsSubmitting(true);
    setNotSent(null);

    const payload = {
      client_request_id: requestId.current,
      type: selectedType,
      people_count: peopleCount,
      anyone_injured: anyoneInjured,
      ...locationFields(chosen, landmark),
      special_needs: specialNeeds || null,
      photo: photoBase64 || null,
      phone: phone.trim().slice(0, 30) || null,
    };

    const result = await submitSOS({ payload, userId: user?.id, send: apiFetch, shrink: shrinkPhoto });
    if (result.state === 'sent') return; // the SOS_SENT listener above takes over
    setNotSent(result);
    setIsSubmitting(false);
  };

  const selectedTypeObj = EMERGENCY_TYPES.find((t) => t.id === selectedType);

  return (
    <div className="max-w-xl mx-auto space-y-5 pb-16">
      {/* Toast */}
      {toast && (
        <div className="fixed bottom-20 md:bottom-6 right-6 z-50 animate-in fade-in">
          <Toast
            title={toast.title}
            message={toast.message}
            type={toast.type}
            onClose={() => setToast(null)}
          />
        </div>
      )}

      {/* Stepper Navigation Header */}
      <div className="bg-surface p-4 rounded-md border border-app-border">
        <div className="flex items-center justify-between text-xs font-mono mb-3">
          <span className="font-bold text-navy-ink uppercase">Emergency Distress Dispatch</span>
          <span className="text-muted-text">Step {step} of 3</span>
        </div>
        <div className="grid grid-cols-3 gap-2">
          <div className={`h-1.5 rounded-full transition-all ${step >= 1 ? 'bg-teal-deep' : 'bg-[#E2DED6]'}`} />
          <div className={`h-1.5 rounded-full transition-all ${step >= 2 ? 'bg-teal-deep' : 'bg-[#E2DED6]'}`} />
          <div className={`h-1.5 rounded-full transition-all ${step >= 3 ? 'bg-teal-deep' : 'bg-[#E2DED6]'}`} />
        </div>
        <div className="flex justify-between text-[11px] text-muted-text mt-2 font-medium">
          <span className={step === 1 ? 'text-teal-deep font-semibold' : ''}>1. Emergency Type</span>
          <span className={step === 2 ? 'text-teal-deep font-semibold' : ''}>2. Incident Details</span>
          <span className={step === 3 ? 'text-teal-deep font-semibold' : ''}>3. Review & Confirm</span>
        </div>
      </div>

      {/* GPS does not work: say so at once, not only at the last step */}
      {step < 3 && gps.state !== 'locating' && chosen?.source !== 'gps' && chosen?.source !== 'user' && (
        <LocationStatus gps={gps} chosen={chosen} canChoose={false} onUseGps={handleUseGps} />
      )}

      {/* STEP 1: SELECT EMERGENCY TYPE */}
      {step === 1 && (
        <div className="space-y-4 animate-in fade-in">
          <div className="text-center sm:text-left">
            <h2 className="text-lg font-bold text-navy-ink">What is your emergency?</h2>
            <p className="text-xs text-muted-text mt-0.5">
              Select the option that best describes your immediate threat.
            </p>
          </div>

          {/* 6 Type Cards in 2-Column Grid */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {EMERGENCY_TYPES.map((item) => {
              const Icon = item.icon;
              const isSelected = selectedType === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setSelectedType(item.id)}
                  className={`p-4 rounded-md text-left transition-all flex flex-col justify-between border ${
                    isSelected
                      ? 'border-2 border-teal-deep bg-[#F0F7F7] shadow-sm'
                      : 'border-app-border bg-surface hover:bg-app-bg'
                  }`}
                >
                  <div className="flex items-start justify-between w-full">
                    <div className={`p-2.5 rounded-md ${isSelected ? 'bg-teal-deep text-white' : 'bg-app-bg text-navy-ink'}`}>
                      <Icon className="w-5 h-5" />
                    </div>
                    {isSelected && (
                      <span className="w-2.5 h-2.5 rounded-full bg-teal-deep mt-1" />
                    )}
                  </div>
                  <div className="mt-3">
                    <h4 className="font-bold text-navy-ink text-sm">{item.title}</h4>
                    <p className="text-[11px] text-muted-text mt-0.5 leading-snug">{item.desc}</p>
                    <span className="inline-block mt-2 text-[10px] font-mono text-muted-text">
                      {item.priorityHint}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>

          <div className="pt-2 flex justify-end">
            <Button
              variant="primary"
              size="md"
              icon={ChevronRight}
              onClick={() => setStep(2)}
              className="w-full sm:w-auto"
            >
              Next: Incident Details
            </Button>
          </div>
        </div>
      )}

      {/* STEP 2: INCIDENT DETAILS */}
      {step === 2 && (
        <div className="space-y-4 animate-in fade-in">
          <div>
            <h2 className="text-lg font-bold text-navy-ink">Incident Details</h2>
            <p className="text-xs text-muted-text mt-0.5">
              Provide crew size and triage flags so responders prepare appropriate boats and medical equipment.
            </p>
          </div>

          <Card className="border-app-border">
            <CardContent className="p-4 sm:p-5 space-y-5">
              {/* Selected Type Summary Banner */}
              <div className="flex items-center justify-between p-3 bg-app-bg rounded-md border border-app-border text-xs">
                <div className="flex items-center gap-2">
                  {selectedTypeObj && <selectedTypeObj.icon className="w-4 h-4 text-teal-deep" />}
                  <span className="font-bold text-navy-ink">{selectedTypeObj?.title}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setStep(1)}
                  className="text-teal-deep hover:underline font-mono text-[11px]"
                >
                  Change Type
                </button>
              </div>

              {/* Number of People with Minus/Plus */}
              <div>
                <label className="block text-xs font-semibold text-navy-ink uppercase tracking-wider mb-2">
                  Number of People in Danger
                </label>
                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    onClick={() => setPeopleCount((p) => Math.max(1, p - 1))}
                    disabled={peopleCount <= 1}
                    className="w-10 h-10 rounded border border-app-border bg-surface hover:bg-app-bg disabled:opacity-40 flex items-center justify-center font-bold text-navy-ink transition-colors"
                  >
                    <Minus className="w-4 h-4" />
                  </button>
                  <div className="w-20 text-center font-mono text-xl font-bold text-navy-ink">
                    {peopleCount}
                  </div>
                  <button
                    type="button"
                    onClick={() => setPeopleCount((p) => p + 1)}
                    className="w-10 h-10 rounded border border-app-border bg-surface hover:bg-app-bg flex items-center justify-center font-bold text-navy-ink transition-colors"
                  >
                    <Plus className="w-4 h-4" />
                  </button>
                  <span className="text-xs text-muted-text ml-2">
                    {peopleCount === 1 ? 'person stranded' : 'persons stranded together'}
                  </span>
                </div>
              </div>

              {/* Anyone Injured Toggle */}
              <div>
                <label className="block text-xs font-semibold text-navy-ink uppercase tracking-wider mb-2">
                  Is Anyone Injured or In Immediate Medical Crisis?
                </label>
                <div className="grid grid-cols-2 gap-3">
                  <button
                    type="button"
                    onClick={() => setAnyoneInjured(false)}
                    className={`py-2.5 px-4 rounded border text-xs font-medium transition-colors ${
                      !anyoneInjured
                        ? 'border-teal-deep bg-[#F0F7F7] text-teal-deep font-bold'
                        : 'border-app-border bg-surface text-muted-text hover:bg-app-bg'
                    }`}
                  >
                    No Injuries Reported
                  </button>
                  <button
                    type="button"
                    onClick={() => setAnyoneInjured(true)}
                    className={`py-2.5 px-4 rounded border text-xs font-medium transition-colors flex items-center justify-center gap-1.5 ${
                      anyoneInjured
                        ? 'border-[#B42318] bg-[#FDF2F2] text-[#B42318] font-bold'
                        : 'border-app-border bg-surface text-muted-text hover:bg-app-bg'
                    }`}
                  >
                    <AlertTriangle className="w-3.5 h-3.5" />
                    Yes, Injured / Critical
                  </button>
                </div>
              </div>

              {/* Optional Photo Upload with Camera / File Upload via PhotoPicker */}
              <PhotoPicker
                value={photoBase64}
                onChange={(val) => {
                  setPhotoBase64(val);
                  setPhotoPreview(val);
                }}
                label="Attach Scene Photo (Optional)"
                helperText="Helps rescue teams assess water depth, building access, and terrain obstacles."
              />

              {/* Additional Details Textarea */}
              <div>
                <label className="block text-xs font-semibold text-navy-ink uppercase tracking-wider mb-1.5">
                  Additional Details / Vulnerabilities
                </label>
                <textarea
                  rows={3}
                  value={specialNeeds}
                  onChange={(e) => setSpecialNeeds(e.target.value)}
                  placeholder="e.g. elderly people, children, landmark, water rising above waist level, insulin needed"
                  className="w-full p-3 text-xs bg-surface border border-app-border rounded focus:outline-none focus:ring-1 focus:ring-teal-deep"
                />
              </div>

              {/* Landmark or Street Identifier */}
              <div>
                <label className="block text-xs font-semibold text-navy-ink uppercase tracking-wider mb-1.5">
                  Landmark / House Address
                </label>
                <Input
                  value={landmark}
                  onChange={(e) => setLandmark(e.target.value)}
                  placeholder="e.g. Near Amberpet Water Tank, H.No 12-4-89"
                  className="text-xs font-sans"
                />
              </div>
            </CardContent>
          </Card>

          {/* Buttons */}
          <div className="flex items-center justify-between pt-2">
            <Button
              variant="outline"
              size="md"
              icon={ChevronLeft}
              onClick={() => setStep(1)}
            >
              Back
            </Button>
            <Button
              variant="primary"
              size="md"
              icon={ChevronRight}
              onClick={() => setStep(3)}
            >
              Next: Confirm Location
            </Button>
          </div>
        </div>
      )}

      {/* STEP 3: REVIEW & CONFIRM */}
      {step === 3 && (
        <div className="space-y-4 animate-in fade-in">
          <div>
            <h2 className="text-lg font-bold text-navy-ink">Review & Confirm SOS</h2>
            <p className="text-xs text-muted-text mt-0.5">
              Check that the place below is right, then send.
            </p>
          </div>

          <div ref={locationRef} className="scroll-mt-20">
            <LocationStatus gps={gps} chosen={chosen} needed={locationNeeded} onUseGps={handleUseGps} />
          </div>

          {/* Interactive Map Pin Selector (Requirement 6: Handle GPS denied, manual pin) */}
          <Card className="border-app-border overflow-hidden">
            <CardHeader className="bg-[#FAF9F6] py-3">
              <div className="flex items-center justify-between">
                <div>
                  <CardTitle className="text-xs uppercase font-mono">Location Pinpoint</CardTitle>
                  <CardDescription className="text-[11px]">
                    Tap map or drag pin to adjust your coordinates
                  </CardDescription>
                </div>
                <Badge variant="teal" mono size="sm">
                  {chosen?.position ? `${lat.toFixed(4)}, ${lng.toFixed(4)}` : t('sos.locationNoPin')}
                </Badge>
              </div>
            </CardHeader>
            <CardContent className="p-0 relative">
              <div className="h-56 w-full relative">
                <MapContainer
                  center={chosen?.position || gps.position || HYDERABAD_CENTER}
                  zoom={chosen?.position ? 15 : gps.position ? 13 : 11}
                  scrollWheelZoom={false}
                  style={{ height: '100%', width: '100%' }}
                >
                  <ResQTileLayer />
                  <LocationPin
                    position={chosen?.position}
                    isGps={chosen?.source === 'gps'}
                    onPlace={setPin}
                  />
                  {!chosen?.position && gps.position && Number.isFinite(gps.accuracy) && (
                    <Circle center={gps.position} radius={gps.accuracy} interactive={false} pathOptions={{ color: '#B54708', weight: 1, fillOpacity: 0.1 }} />
                  )}
                </MapContainer>
                {!chosen?.position && (
                  <p className="absolute top-2 left-14 right-2 z-[1000] pointer-events-none px-3 py-1.5 rounded border border-[#B54708] bg-[#FEF6EE] text-[11px] font-semibold text-[#7A2E0E]">
                    {t('sos.locationMapOnly')}
                  </p>
                )}
              </div>
              <div className="p-3 bg-surface border-t border-app-border text-xs flex items-center justify-between">
                <span className="font-semibold text-navy-ink truncate">
                  {zone && (zone.risk_level === 'unknown' ? t('location.outsideZones') : zone.zone_name)}
                </span>
                {chosen?.position && <span className="text-[11px] text-muted-text">Pin is draggable</span>}
              </div>
            </CardContent>
          </Card>

          {/* The other way to say where you are. Not in the way when GPS works. */}
          {(chosen?.source !== 'gps' || landmark) && (
            <div>
              <label htmlFor="sos-place" className="block text-xs font-semibold text-navy-ink uppercase tracking-wider mb-1.5">
                {t('sos.landmark')}
              </label>
              <Input
                id="sos-place"
                value={landmark}
                onChange={(e) => setLandmark(e.target.value)}
                placeholder={t('sos.landmarkPlaceholder')}
                className="text-xs font-sans"
              />
            </div>
          )}

          {/* Summary Details Card */}
          <Card className="border-app-border">
            <CardHeader className="py-3 bg-[#FAF9F6]">
              <CardTitle className="text-xs uppercase font-mono">Distress Summary</CardTitle>
            </CardHeader>
            <CardContent className="p-4 divide-y divide-app-border text-xs">
              <div className="py-2 flex justify-between items-center">
                <span className="text-muted-text">Emergency Type:</span>
                <span className="font-bold text-navy-ink">{selectedTypeObj?.title}</span>
              </div>
              <div className="py-2 flex justify-between items-center">
                <span className="text-muted-text">People Count:</span>
                <span className="font-mono font-bold text-navy-ink">{peopleCount}</span>
              </div>
              <div className="py-2 flex justify-between items-center">
                <span className="text-muted-text">Injuries / Trauma:</span>
                {anyoneInjured ? (
                  <Badge variant="critical" size="sm">Yes - Medical Critical</Badge>
                ) : (
                  <Badge variant="low" size="sm">None Reported</Badge>
                )}
              </div>
              {specialNeeds && (
                <div className="py-2 flex justify-between items-start gap-4">
                  <span className="text-muted-text shrink-0">Notes:</span>
                  <span className="text-right text-navy-ink">{specialNeeds}</span>
                </div>
              )}
              {landmark && (
                <div className="py-2 flex justify-between items-start gap-4">
                  <span className="text-muted-text shrink-0">Landmark:</span>
                  <span className="text-right font-medium text-navy-ink">{landmark}</span>
                </div>
              )}
              {photoPreview && (
                <div className="py-2 flex justify-between items-center">
                  <span className="text-muted-text">Attached Photo:</span>
                  <span className="text-teal-deep font-medium">1 photo attached</span>
                </div>
              )}
            </CardContent>
          </Card>

          {/* The server has not confirmed this SOS. Never make this look like success. */}
          {notSent && (
            <div role="alert" className="p-4 rounded-md bg-[#FDF2F2] border-2 border-[#B42318] space-y-3 animate-in fade-in">
              <div className="flex items-start gap-3">
                <AlertTriangle className="w-6 h-6 text-[#B42318] shrink-0" />
                <div className="text-xs text-[#7A271A] space-y-1">
                  <h4 className="text-lg font-bold text-[#B42318]">
                    {t(notSent.state === 'kept' ? 'sos.notSentTitle' : 'sos.notSentFinalTitle')}
                  </h4>
                  <p>{t('sos.notSentBody')}</p>
                  {notSent.limited && <p>{t('sos.notSentLimited')}</p>}
                  {notSent.state === 'kept' && <p>{t('sos.notSentKept')}</p>}
                  {notSent.state === 'lost' && <p>{t('sos.notSentNoRoom')}</p>}
                  {notSent.state === 'refused' && <p>{t('sos.notSentRefused')} {notSent.message}</p>}
                  {notSent.item?.photoLeftOut && <p>{t('sos.photoLeftOut')}</p>}
                </div>
              </div>
              <Call112Button className="w-full" />
              <a
                href={generateSmsLink({
                  id: 'NOT-SENT',
                  location: chosen,
                  words: landmark,
                  type: selectedTypeObj?.title || selectedType,
                  count: peopleCount,
                })}
                className="flex items-center justify-center gap-2 px-3 py-2 rounded border border-[#B42318] text-[#B42318] text-xs font-semibold"
              >
                <MessageSquare className="w-4 h-4" />
                {t('sos.smsBySelf')}
              </a>
            </div>
          )}

          {/* Contact number: asked for, but never required */}
          <div>
            <label htmlFor="sos-phone" className="block text-xs font-semibold text-navy-ink uppercase tracking-wider mb-1.5">
              {t('sos.contactPhone')}
            </label>
            <Input
              id="sos-phone"
              type="tel"
              inputMode="tel"
              value={phone}
              onChange={(e) => setTypedPhone(e.target.value)}
              placeholder="+91-9876543210"
              maxLength={30}
              className="text-xs font-mono"
            />
            {(!phone.trim() || looksWrong) && (
              <p className="text-xs text-[#B54708] mt-1" role="status">
                {t(looksWrong ? 'sos.contactPhoneCheck' : 'sos.contactPhoneMissing')}
              </p>
            )}
          </div>

          {/* Red Send SOS Button */}
          <div className="space-y-2 pt-2">
            <Button
              variant="danger"
              size="lg"
              icon={ShieldAlert}
              onClick={handleSendSOS}
              loading={isSubmitting}
              disabled={isSubmitting}
              className="w-full py-4 text-base font-bold shadow-md bg-[#B42318] hover:bg-[#91180F]"
            >
              {isSubmitting ? 'Transmitting SOS Signal...' : notSent ? t('sos.tryAgainNow') : 'Transmit Emergency SOS Signal'}
            </Button>
            <p className="text-[11px] text-center text-muted-text">
              By sending this signal, SEOC Central Command and nearby SDRF/NDRF teams are notified instantly.
            </p>
            <div className="text-center pt-1">
              <span className="text-[11px] text-muted-text">Zero data connection? </span>
              <a
                href={generateSmsLink({
                  id: `FQ-OFFLINE-${Date.now().toString().slice(-4)}`,
                  location: chosen,
                  words: landmark,
                  type: selectedTypeObj?.title || selectedType,
                  count: peopleCount,
                })}
                className="text-[11px] font-semibold text-[#B54708] hover:underline inline-flex items-center gap-1"
              >
                <MessageSquare className="w-3 h-3" />
                {t('sos.smsBySelf')}
              </a>
            </div>
          </div>

          <div className="flex justify-start">
            <Button
              variant="outline"
              size="sm"
              icon={ChevronLeft}
              onClick={() => setStep(2)}
              disabled={isSubmitting}
            >
              Back to Details
            </Button>
          </div>
        </div>
      )}
    </div>
  );
};

export default SendSOSPage;
