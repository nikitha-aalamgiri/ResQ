import React, { useState, useRef } from 'react';
import { MyLocationNote } from '../../components/common/MyLocation';
import { useFlyToMe, useMyLocation } from '../../lib/useMyLocation';
import { FloodMap, Layers, Legend } from '../../components/map';
import { Card, CardHeader, CardTitle, CardDescription, CardContent, Badge, Button } from '../../components/ui';
import { HYDERABAD_CENTER } from '../../data/mockData';
import { useSOSList } from '../../lib/useSOSList';
import { SOSLoadError } from '../../components/common/SOSLoadError';
import { ShieldAlert, Radio, Compass, Building2, Bell, CheckCircle2 } from 'lucide-react';

export const AdminMapPage = () => {
  const mapRef = useRef(null);
  const { incidents, loading, loadError, refresh } = useSOSList();
  const openSOS = incidents.filter((i) => i.status !== 'RESOLVED');

  const [layers, setLayers] = useState({
    zones: true,
    shelters: true,
    hospitals: true,
    roads: true,
    sos: true,
    responders: true,
    rainfall: true, // Enabled for Admin radar view
  });

  const me = useMyLocation('on-tap');
  useFlyToMe(mapRef, me);
  const [selectedItem, setSelectedItem] = useState(null);

  const handleToggleLayer = (key) => {
    setLayers((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-surface p-4 rounded-md border border-app-border">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="text-lg font-bold text-navy-ink font-mono">
              SEOC UNIFIED GEOSPATIAL COMMAND TERMINAL
            </h2>
            <Badge variant="critical" size="sm">Admin Master</Badge>
          </div>
          <p className="text-xs text-muted-text font-mono">
            State Emergency Operations Center • Integrated Multi-Agency GIS Layer Console
          </p>
        </div>
        <div className="flex items-center gap-2 font-mono text-xs">
          <span className="text-muted-text">Active GIS Feeds:</span>
          <Badge variant="teal">7 Feeds Live</Badge>
        </div>
      </div>

      <SOSLoadError error={loadError} onRetry={refresh} />
      {me.asked && <MyLocationNote me={me} />}

      {/* Map + Checklist Panel Layout (Admin Version) */}
      <div className="flex flex-col lg:flex-row items-start gap-4">
        {/* Map Canvas */}
        <div className="relative flex-1 w-full">
          <FloodMap
            ref={mapRef}
            layers={layers}
            height="580px"
            center={HYDERABAD_CENTER}
            zoom={12}
            userLocation={me.position}
            sosList={openSOS}
            onSelect={(type, data) => setSelectedItem({ type, data })}
          />

          {/* Floating Legend */}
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

        {/* Admin Right-Hand Checklist Panel (Requirement 2) */}
        <Layers
          role="admin"
          layers={layers}
          onToggleLayer={handleToggleLayer}
          sosCount={loading || loadError ? null : openSOS.length}
          className="shrink-0"
        />
      </div>

      {/* Inspected Feature Tray */}
      {selectedItem && (
        <Card className="border-app-border animate-in fade-in">
          <CardHeader className="py-2.5 bg-[#FAF9F6] flex flex-row items-center justify-between">
            <CardTitle className="text-sm">
              Inspected Item: {selectedItem.data.name || selectedItem.data.id || selectedItem.data.callsign}
            </CardTitle>
            <Button variant="ghost" size="sm" onClick={() => setSelectedItem(null)}>
              Dismiss
            </Button>
          </CardHeader>
          <CardContent className="p-3 text-xs text-muted-text font-mono">
            <pre className="overflow-x-auto p-2 bg-app-bg rounded border border-app-border">
              {JSON.stringify(selectedItem.data, null, 2)}
            </pre>
          </CardContent>
        </Card>
      )}
    </div>
  );
};

export default AdminMapPage;
