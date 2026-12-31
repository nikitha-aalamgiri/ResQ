import React, { useState, useRef } from 'react';
import { FloodMap, Layers, Legend } from '../../components/map';
import { Card, CardHeader, CardTitle, CardDescription, CardContent, Badge, Button } from '../../components/ui';
import { HYDERABAD_CENTER } from '../../data/mockData';
import { MyLocationNote } from '../../components/common/MyLocation';
import { useFlyToMe, useMyLocation } from '../../lib/useMyLocation';
import { AlertCircle, MapPin, Building2, Phone, Compass, Info, CheckCircle2 } from 'lucide-react';

export const CitizenMapPage = () => {
  const mapRef = useRef(null);

  const [layers, setLayers] = useState({
    zones: true,
    shelters: true,
    hospitals: true,
    roads: true,
    sos: true,
    responders: false,
    rainfall: false,
  });

  const me = useMyLocation();
  useFlyToMe(mapRef, me);
  const [selectedEntity, setSelectedEntity] = useState(null);

  const handleToggleLayer = (key) => {
    setLayers((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const handleSelectLocation = (loc) => {
    if (mapRef.current) {
      mapRef.current.flyTo(loc.lat, loc.lng, 15);
    }
    setSelectedEntity({ type: loc.category.toLowerCase(), data: loc.data });
  };

  return (
    <div className="space-y-4">
      {/* Header & Layer Controls (Citizen Version: Chip row + Search Box) */}
      <div className="bg-surface p-4 rounded-md border border-app-border space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <h2 className="text-lg font-bold text-navy-ink">Citizen Evacuation & Safety Map</h2>
            <p className="text-xs text-muted-text">
              Real-time spatial visualization of flood corridors, active shelters, emergency hospitals, and impassable routes.
            </p>
          </div>
          <Badge variant="teal">Hyderabad Sector</Badge>
        </div>

        {/* Citizen Layer Chips & Search */}
        <Layers
          role="citizen"
          layers={layers}
          onToggleLayer={handleToggleLayer}
          onSelectLocation={handleSelectLocation}
        />
        <MyLocationNote me={me} />
      </div>

      {/* Map Canvas with Floating Controls */}
      <div className="relative">
        <FloodMap
          ref={mapRef}
          layers={layers}
          height="540px"
          center={HYDERABAD_CENTER}
          zoom={12}
          userLocation={me.position}
          onSelect={(type, data) => setSelectedEntity({ type, data })}
        />

        {/* Floating Legend with Zoom & Locate Buttons (Bottom Right / Top Right) */}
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

      {/* Selected Entity Inspector Tray */}
      {selectedEntity && (
        <Card className="border-app-border animate-in fade-in">
          <CardHeader className="bg-[#FAF9F6] py-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <span className="text-xs font-semibold text-muted-text uppercase tracking-wider">
                  Inspected Feature
                </span>
                <Badge variant="teal">{selectedEntity.type}</Badge>
              </div>
              <Button variant="ghost" size="sm" onClick={() => setSelectedEntity(null)}>
                Close
              </Button>
            </div>
          </CardHeader>
          <CardContent className="p-4 text-xs space-y-2">
            <h4 className="text-sm font-bold text-navy-ink">
              {selectedEntity.data.name || selectedEntity.data.id}
            </h4>
            <p className="text-muted-text">
              {selectedEntity.data.description || selectedEntity.data.reason || selectedEntity.data.location || selectedEntity.data.address}
            </p>
            {selectedEntity.data.contact && (
              <div className="flex items-center gap-2 pt-1 font-mono text-teal-deep">
                <Phone className="w-3.5 h-3.5" />
                <span>Contact Desk: {selectedEntity.data.contact}</span>
              </div>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  );
};

export default CitizenMapPage;
