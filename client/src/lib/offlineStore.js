/**
 * ResQ Offline Data Cache & Synchronization Engine (Step 8)
 * Manages local storage persistence for shelters, contacts and flood zones.
 * Unsent SOS requests are in sosQueue.js.
 */

const STORAGE_KEYS = {
  SHELTERS: 'resq_cache_shelters',
  ZONES: 'resq_cache_zones',
  CONTACTS: 'resq_cache_contacts',
  LAST_ROUTE: 'resq_cache_last_route',
};

// Fallback Relief Shelters for Offline Mode
export const DEFAULT_OFFLINE_SHELTERS = [
  {
    id: 'sh-hyd-01',
    name: 'Kotla Vijaya Bhaskara Reddy Indoor Stadium Relief Center',
    address: 'Yousufguda Main Road, Hyderabad',
    lat: 17.4375,
    lng: 78.4385,
    capacity: 800,
    occupancy: 520,
    spare_capacity: 280,
    status: 'open',
    distance_km: 4.2,
    drive_time_mins: 14,
    food_available: true,
    water_available: true,
    medical_available: true,
    wheelchair_accessible: true,
    pets_allowed: true,
    contact_phone: '+91-40-23451234',
    resources: { food_packets: 450, water_pouches: 1200, medical_kits: 80, blankets: 300 }
  },
  {
    id: 'sh-hyd-02',
    name: 'Lal Bahadur Shastri Stadium Relief Camp',
    address: 'Fateh Maidan Road, Basheer Bagh, Hyderabad',
    lat: 17.3995,
    lng: 78.4745,
    capacity: 1200,
    occupancy: 890,
    spare_capacity: 310,
    status: 'open',
    distance_km: 2.8,
    drive_time_mins: 9,
    food_available: true,
    water_available: true,
    medical_available: true,
    wheelchair_accessible: true,
    pets_allowed: false,
    contact_phone: '+91-40-23234567',
    resources: { food_packets: 800, water_pouches: 2500, medical_kits: 150, blankets: 600 }
  },
  {
    id: 'sh-hyd-03',
    name: 'Saroornagar Indoor Stadium Evacuation Hub',
    address: 'LB Nagar Main Road, Saroornagar, Hyderabad',
    lat: 17.3570,
    lng: 78.5320,
    capacity: 600,
    occupancy: 410,
    spare_capacity: 190,
    status: 'open',
    distance_km: 5.6,
    drive_time_mins: 16,
    food_available: true,
    water_available: true,
    medical_available: true,
    wheelchair_accessible: true,
    pets_allowed: true,
    contact_phone: '+91-40-24056789',
    resources: { food_packets: 350, water_pouches: 900, medical_kits: 60, blankets: 250 }
  },
  {
    id: 'sh-hyd-04',
    name: 'Gachibowli Sports Complex Regional Relief Camp',
    address: 'Old Mumbai Highway, Gachibowli, Hyderabad',
    lat: 17.4435,
    lng: 78.3490,
    capacity: 1500,
    occupancy: 340,
    spare_capacity: 1160,
    status: 'open',
    distance_km: 16.5,
    drive_time_mins: 45,
    food_available: true,
    water_available: true,
    medical_available: true,
    wheelchair_accessible: true,
    pets_allowed: true,
    contact_phone: '+91-40-23001122',
    resources: { food_packets: 1100, water_pouches: 3500, medical_kits: 200, blankets: 900 }
  },
  {
    id: 'sh-hyd-05',
    name: 'Amberpet Community Relief Hall',
    address: '6-3-248, Amberpet Main Road, Hyderabad',
    lat: 17.3910,
    lng: 78.5180,
    capacity: 400,
    occupancy: 380,
    spare_capacity: 20,
    status: 'filling_fast',
    distance_km: 3.5,
    drive_time_mins: 10,
    food_available: true,
    water_available: true,
    medical_available: false,
    wheelchair_accessible: false,
    pets_allowed: false,
    contact_phone: '+91-40-27409876',
    resources: { food_packets: 120, water_pouches: 400, medical_kits: 15, blankets: 80 }
  }
];

// Fallback Emergency Contacts
export const DEFAULT_OFFLINE_CONTACTS = [
  {
    id: 'c-112',
    name: 'Police Emergency & National Dispatch',
    number: '112',
    agency: 'Telangana State Police Command',
    category: 'primary',
    demo: true
  },
  {
    id: 'c-108',
    name: 'Emergency Medical & Ambulance Triage',
    number: '108',
    agency: 'EMRI GVK Emergency Health Services',
    category: 'primary',
    demo: true
  },
  {
    id: 'c-101',
    name: 'Fire & Flood Water Rescue (SDRF Boats)',
    number: '101',
    agency: 'Telangana Disaster Response & Fire Services',
    category: 'primary',
    demo: true
  },
  {
    id: 'c-1098',
    name: 'Childline Emergency Rescue',
    number: '1098',
    agency: 'Ministry of Women & Child Development',
    category: 'primary',
    demo: true
  },
  {
    id: 'c-1070',
    name: 'State Disaster Management Control Room',
    number: '1070',
    agency: 'Telangana State Disaster Management Authority (TSDMA)',
    category: 'resource',
    demo: true
  },
  {
    id: 'c-ghmc',
    name: 'GHMC Emergency Operations Flood Cell',
    number: '040-21111111',
    agency: 'Greater Hyderabad Municipal Corporation',
    category: 'resource',
    demo: true
  }
];

export function getCachedShelters() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.SHELTERS);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    }
  } catch (e) {
    // Fallback
  }
  return DEFAULT_OFFLINE_SHELTERS;
}

export function saveCachedShelters(shelters) {
  try {
    if (Array.isArray(shelters) && shelters.length > 0) {
      localStorage.setItem(STORAGE_KEYS.SHELTERS, JSON.stringify(shelters));
    }
  } catch (e) {
    // Ignore storage limits
  }
}

export function getCachedContacts() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.CONTACTS);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    }
  } catch (e) {
    // Fallback
  }
  return DEFAULT_OFFLINE_CONTACTS;
}

export function saveCachedContacts(contacts) {
  try {
    localStorage.setItem(STORAGE_KEYS.CONTACTS, JSON.stringify(contacts));
  } catch (e) {
    // Ignore
  }
}

export function getCachedZones() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.ZONES);
    return raw ? JSON.parse(raw) : null;
  } catch (e) {
    return null;
  }
}

export function saveCachedZones(zones) {
  try {
    localStorage.setItem(STORAGE_KEYS.ZONES, JSON.stringify(zones));
  } catch (e) {
    // Ignore
  }
}

export function getLastRoute() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.LAST_ROUTE);
    return raw ? JSON.parse(raw) : null;
  } catch (e) {
    return null;
  }
}

export function saveLastRoute(routeData) {
  try {
    localStorage.setItem(STORAGE_KEYS.LAST_ROUTE, JSON.stringify(routeData));
  } catch (e) {
    // Ignore
  }
}

/**
 * Generate simulated SMS SOS link with pre-filled ID, coordinates and type (Requirement 5)
 */
export function generateSmsLink({ id = 'FQ-OFFLINE', location = null, words = '', type, count }) {
  // Only a place we really have. "Pin" and "GPS" are different: a pin can be placed by hand.
  const place = [
    location?.position &&
      `${location.source === 'gps' ? 'GPS' : 'Map pin placed by hand'}: ${location.position.map((n) => n.toFixed(5)).join(',')}`,
    words.trim() && `Address/landmark: ${words.trim()}`,
    !location?.position && 'LOCATION NOT CONFIRMED, please call me',
  ].filter(Boolean).join(' - ');
  const text = encodeURIComponent(`RESQ SOS [${id}] - Type: ${type} - People: ${count} - ${place} - Immediate Rescue Needed`);
  return `sms:112?body=${text}`;
}
