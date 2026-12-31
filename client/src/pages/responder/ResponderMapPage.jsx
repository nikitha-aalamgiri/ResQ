import React, { useState, useRef } from 'react';
import { MyLocationNote } from '../../components/common/MyLocation';
import { useFlyToMe, useMyLocation } from '../../lib/useMyLocation';
import { FloodMap, Layers, Legend } from '../../components/map';
import { Card, CardHeader, CardTitle, CardDescription, CardContent, Badge, Button, Modal, Toast } from '../../components/ui';
import { HYDERABAD_CENTER } from '../../data/mockData';
import { useAuth } from '../../context/AuthContext';
import { apiFetch } from '../../lib/api';
import { broadcastSOSEvent } from '../../lib/broadcast';
import { useSOSList } from '../../lib/useSOSList';
import { SOSLoadError } from '../../components/common/SOSLoadError';
import { LocationSource } from '../../components/common/SOSLocation';
import { pinOf } from '../../lib/location';
import { Radio, Phone, Users, AlertTriangle, Send, CheckCircle2, Shield, Navigation } from 'lucide-react';

export const ResponderMapPage = () => {
  const mapRef = useRef(null);
  const { user, profile } = useAuth();
  const { incidents, loading, loadError, refresh } = useSOSList();
  const openSOS = incidents.filter((i) => i.status !== 'RESOLVED');

  const [layers, setLayers] = useState({
    zones: true,
    shelters: true,
    hospitals: true,
    roads: true,
    sos: true,
    responders: true,
    rainfall: false,
  });

  const me = useMyLocation('now');
  useFlyToMe(mapRef, me);
  const [selectedId, setSelectedId] = useState(null);
  const [claiming, setClaiming] = useState(false);
  const selectedIncident = incidents.find((i) => i.id === selectedId) || null;
  // Only a waiting SOS that is free, or that an admin gave to me, can be accepted
  const canAccept =
    selectedIncident?.status === 'WAITING' &&
    (!selectedIncident.assigned_responder_id || selectedIncident.assigned_responder_id === user?.id);
  const [modalOpen, setModalOpen] = useState(false);
  const [toast, setToast] = useState(null);

  const handleToggleLayer = (key) => {
    setLayers((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  // Called when popup or list clicks an incident
  const handleSelectIncident = (type, item) => {
    if (type === 'sos') {
      setSelectedId(item.id);
      setModalOpen(true);
    }
  };

  const handleAccept = async () => {
    setClaiming(true);
    try {
      await apiFetch(`/sos/${selectedId}/take`, { method: 'PATCH', body: JSON.stringify({}) });
      broadcastSOSEvent({
        type: 'SOS_ASSIGNED',
        sosId: selectedId,
        responderId: user?.id,
        responderName: profile?.full_name,
      });
      setToast({ title: 'Incident Claimed', message: `${selectedId} is now assigned to you.`, type: 'low' });
      setModalOpen(false);
    } catch (err) {
      setToast({
        title: err.status === 409 ? 'Incident Already Assigned' : 'Claim Failed',
        message: err.message,
        type: 'critical',
      });
    } finally {
      setClaiming(false);
      refresh();
    }
  };

  return (
    <div className="space-y-4">
      {/* Toast Notification */}
      {toast && (
        <div className="fixed bottom-6 right-6 z-50 animate-in fade-in">
          <Toast
            title={toast.title}
            message={toast.message}
            type={toast.type}
            onClose={() => setToast(null)}
          />
        </div>
      )}

      {/* Header & Responder Quick Layer Toggles */}
      <div className="bg-surface p-4 rounded-md border border-app-border space-y-2.5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-lg font-bold text-navy-ink font-mono">
                TACTICAL INCIDENT DISPATCH MAP
              </h2>
              <Badge variant="high" size="sm">Field Live</Badge>
            </div>
            <p className="text-xs text-muted-text font-mono">
              Live distress telemetry • Click any red marker to open incident dossier
            </p>
          </div>
          <div className="flex items-center gap-2">
            <span className="text-xs text-muted-text font-mono">Open Incidents:</span>
            <Badge variant="critical" mono>{loading || loadError ? '–' : openSOS.length} Active</Badge>
          </div>
        </div>

        {/* Responder Compact Toggles */}
        <Layers
          role="responder"
          layers={layers}
          onToggleLayer={handleToggleLayer}
        />
      </div>

      <SOSLoadError error={loadError} onRetry={refresh} />
      <MyLocationNote me={me} />

      {/* Map View */}
      <div className="relative">
        <FloodMap
          ref={mapRef}
          layers={layers}
          height="550px"
          center={HYDERABAD_CENTER}
          zoom={13}
          userLocation={me.position}
          sosList={openSOS}
          onSelect={handleSelectIncident}
        />

        {/* Floating Legend with Controls */}
        <div className="absolute bottom-4 right-4 z-[400] flex flex-col items-end gap-2">
          <Legend
            onZoomIn={() => mapRef.current?.zoomIn()}
            onZoomOut={() => mapRef.current?.zoomOut()}
            onLocateUser={me.locate}
            onResetView={() => mapRef.current?.resetView()}
            locating={me.locating}
          />
        </div>
      </div>

      {/* Active Incident Dossier Modal (Requirement 4: "open incident link") */}
      <Modal
        isOpen={modalOpen}
        onClose={() => setModalOpen(false)}
        title={selectedIncident ? `Triage Dossier: ${selectedIncident.id}` : 'Incident Details'}
        description="Life-safety emergency dispatch record in Hyderabad sector"
        footer={
          <>
            <Button variant="outline" size="sm" onClick={() => setModalOpen(false)}>
              Close
            </Button>
            <Button
              variant="primary"
              size="sm"
              icon={Send}
              onClick={handleAccept}
              loading={claiming}
              disabled={claiming || !canAccept}
            >
              {canAccept || !selectedIncident
                ? 'Accept Field Assignment'
                : selectedIncident.assigned_responder_id === user?.id
                ? 'Already Yours'
                : 'Assigned to Other Unit'}
            </Button>
          </>
        }
      >
        {selectedIncident && (
          <div className="space-y-3 text-xs">
            <div className="p-3 bg-[#FAF9F6] rounded-md border border-app-border space-y-1.5">
              <div className="flex justify-between items-center">
                <span className="font-semibold text-navy-ink text-sm">{selectedIncident.citizen_name}</span>
                <Badge variant={selectedIncident.priority}>{selectedIncident.priority}</Badge>
              </div>
              <p className="font-mono text-muted-text flex items-center gap-1">
                <Phone className="w-3 h-3 text-teal-deep" />
                {selectedIncident.citizen_phone || 'No phone given'}
              </p>
              <p className="text-navy-ink font-medium">{selectedIncident.emergency_type}</p>
            </div>

            <div className="grid grid-cols-2 gap-2 text-[11px] font-mono">
              <div className="p-2 border border-app-border rounded bg-surface">
                <span className="text-muted-text block">Location</span>
                <span className="font-medium text-navy-ink">{selectedIncident.address}</span>
              </div>
              <div className="p-2 border border-app-border rounded bg-surface">
                <span className="text-muted-text block">Persons Trapped</span>
                <span className="font-bold text-[#B42318]">{selectedIncident.people_count} Individuals</span>
              </div>
            </div>

            {selectedIncident.special_needs && (
              <div className="p-2.5 border border-[#F8D2D0] bg-[#FDF2F2] rounded text-[#B42318]">
                <strong>Special Triage Need:</strong> {selectedIncident.special_needs}
              </div>
            )}

            <div className="p-2 border border-app-border rounded bg-app-bg text-[11px] font-mono">
              {pinOf(selectedIncident) && <p>{pinOf(selectedIncident).map((n) => n.toFixed(4)).join(', ')}</p>}
              <LocationSource sos={selectedIncident} />
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
};

export default ResponderMapPage;
