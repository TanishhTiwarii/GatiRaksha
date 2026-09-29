import React, { useState, useEffect, useRef } from 'react';
import {
  RoadSegment,
  Incident,
  AlternateRoute,
  SystemNotification
} from '../types';
import { IndoreMap } from './IndoreMap';
import { useAuth } from '../context/AuthContext';
import { ApiService, API_BASE } from '../services/api';
import {
  Search,
  Navigation,
  AlertTriangle,
  MapPin,
  Clock,
  GitFork,
  CheckCircle2,
  Bell,
  Sparkles,
  ShieldAlert,
  Camera,
  Send,
  LogOut,
  Moon,
  Sun
} from 'lucide-react';

const INDORE_HUBS = [
  'Vijay Nagar Square',
  'Palasia Square',
  'Rajwada City Center',
  'Bhawarkuan Square',
  'LIG Square',
  'Geeta Bhawan Square',
  'Indore Railway Station',
  'Indore Airport (IDR)',
  'Super Corridor'
];

interface CivilianAppProps {
  roads: RoadSegment[];
  incidents: Incident[];
  notifications: SystemNotification[];
  junctions?: any[];
  constructions?: any[];
}

/*
 * ============================================================
 * ROUTE-AWARE ROAD CLOSURE ENGINE
 * ============================================================
 *
 * IMPORTANT:
 *
 * A road closure must NOT automatically alert every civilian.
 *
 * The civilian receives the socket event, but this component
 * decides whether the closed road actually intersects the
 * user's ACTIVE route.
 *
 * The old implementation used a 450m corridor and accepted
 * ONE nearby point as enough evidence.
 *
 * That was too permissive and could classify unrelated roads
 * such as Airport Road / Super Corridor as route-affecting.
 *
 * The new implementation:
 *
 * 1. Uses a much smaller geographic tolerance.
 * 2. Samples the road geometry.
 * 3. Requires meaningful proximity rather than one isolated
 *    coordinate.
 * 4. Checks both road -> route and route -> road geometry.
 * 5. Fails CLOSED when route geometry is unavailable.
 *
 * Later, when Google Routes is enabled, the same function can
 * consume the real Google route polyline.
 */

type LatLngPoint = [number, number];

/*
 * Conservative threshold.
 *
 * 450m was causing false positives.
 * 100m is much closer to an actual road corridor.
 */
const ROUTE_RELEVANCE_THRESHOLD_METERS = 100;

/*
 * For a road to be considered relevant, we want more than
 * one isolated coordinate to be near the route.
 */
const MIN_CLOSE_GEOMETRY_POINTS = 2;

const toRadians = (value: number) =>
  (value * Math.PI) / 180;

const haversineDistanceMeters = (
  a: LatLngPoint,
  b: LatLngPoint
) => {
  const earthRadiusMeters = 6371000;

  const lat1 = toRadians(a[0]);
  const lat2 = toRadians(b[0]);

  const deltaLat = toRadians(
    b[0] - a[0]
  );

  const deltaLng = toRadians(
    b[1] - a[1]
  );

  const sinLat =
    Math.sin(deltaLat / 2);

  const sinLng =
    Math.sin(deltaLng / 2);

  const value =
    sinLat * sinLat +
    Math.cos(lat1) *
      Math.cos(lat2) *
      sinLng *
      sinLng;

  return (
    2 *
    earthRadiusMeters *
    Math.atan2(
      Math.sqrt(value),
      Math.sqrt(1 - value)
    )
  );
};

/*
 * Geographic point -> line segment distance.
 */
const pointToSegmentDistanceMeters = (
  point: LatLngPoint,
  segmentStart: LatLngPoint,
  segmentEnd: LatLngPoint
) => {
  const referenceLat =
    toRadians(point[0]);

  const metersPerDegreeLat = 111320;

  const metersPerDegreeLng =
    111320 *
    Math.cos(referenceLat);

  const px =
    (point[1] - segmentStart[1]) *
    metersPerDegreeLng;

  const py =
    (point[0] - segmentStart[0]) *
    metersPerDegreeLat;

  const sx = 0;
  const sy = 0;

  const ex =
    (segmentEnd[1] -
      segmentStart[1]) *
    metersPerDegreeLng;

  const ey =
    (segmentEnd[0] -
      segmentStart[0]) *
    metersPerDegreeLat;

  const dx = ex - sx;
  const dy = ey - sy;

  const segmentLengthSquared =
    dx * dx + dy * dy;

  if (segmentLengthSquared === 0) {
    return Math.sqrt(
      px * px + py * py
    );
  }

  const projection =
    Math.max(
      0,
      Math.min(
        1,
        ((px - sx) * dx +
          (py - sy) * dy) /
          segmentLengthSquared
      )
    );

  const closestX =
    sx + projection * dx;

  const closestY =
    sy + projection * dy;

  return Math.sqrt(
    (px - closestX) *
      (px - closestX) +
      (py - closestY) *
      (py - closestY)
  );
};

/*
 * Distance from one point to an entire polyline.
 */
const pointToPolylineDistanceMeters = (
  point: LatLngPoint,
  polyline: LatLngPoint[]
) => {
  if (!polyline.length) {
    return Infinity;
  }

  if (polyline.length === 1) {
    return haversineDistanceMeters(
      point,
      polyline[0]
    );
  }

  let minimum =
    Infinity;

  for (
    let i = 0;
    i < polyline.length - 1;
    i += 1
  ) {
    const distance =
      pointToSegmentDistanceMeters(
        point,
        polyline[i],
        polyline[i + 1]
      );

    if (distance < minimum) {
      minimum = distance;
    }
  }

  return minimum;
};

/*
 * Google encoded polyline decoder.
 */
const decodeGooglePolyline = (
  encoded: string
): LatLngPoint[] => {
  const points: LatLngPoint[] = [];

  let index = 0;
  let lat = 0;
  let lng = 0;

  while (
    index <
    encoded.length
  ) {
    let shift = 0;
    let result = 0;
    let byte = 0;

    do {
      byte =
        encoded.charCodeAt(
          index++
        ) - 63;

      result |=
        (byte & 0x1f) << shift;

      shift += 5;
    } while (byte >= 0x20);

    const latitudeChange =
      result & 1
        ? ~(result >> 1)
        : result >> 1;

    lat += latitudeChange;

    shift = 0;
    result = 0;

    do {
      byte =
        encoded.charCodeAt(
          index++
        ) - 63;

      result |=
        (byte & 0x1f) << shift;

      shift += 5;
    } while (byte >= 0x20);

    const longitudeChange =
      result & 1
        ? ~(result >> 1)
        : result >> 1;

    lng += longitudeChange;

    points.push([
      lat / 1e5,
      lng / 1e5
    ]);
  }

  return points;
};

/*
 * Extract route geometry from all supported formats.
 */
const extractRoutePoints = (
  directionsData: any,
  routeIndex = 0
): LatLngPoint[] => {
  const route =
    directionsData?.routes?.[routeIndex] ||
    directionsData?.routes?.[0] ||
    directionsData;

  if (!route) {
    return [];
  }

  /*
   * Current GatiRaksha fallback route.
   */
  if (
    Array.isArray(
      route.pathPoints
    ) &&
    route.pathPoints.length >= 2
  ) {
    return route.pathPoints;
  }

  /*
   * Direct pathPoints response.
   */
  if (
    Array.isArray(
      directionsData?.pathPoints
    ) &&
    directionsData.pathPoints.length >=
      2
  ) {
    return directionsData.pathPoints;
  }

  /*
   * Native OSRM GeoJSON route geometry.
   * OSRM returns [lng, lat], while Leaflet/GatiRaksha uses
   * [lat, lng]. Supporting this here is important because the
   * selected alternate route must be drawable immediately after
   * the user clicks SWITCH TO ALTERNATE ROUTE.
   */
  const osrmCoordinates =
    route?.geometry?.type === 'LineString' &&
    Array.isArray(route?.geometry?.coordinates)
      ? route.geometry.coordinates
      : [];

  if (osrmCoordinates.length >= 2) {
    return osrmCoordinates
      .filter(
        (point: any) =>
          Array.isArray(point) &&
          point.length >= 2 &&
          Number.isFinite(Number(point[0])) &&
          Number.isFinite(Number(point[1]))
      )
      .map(
        (point: [number, number]) =>
          [
            Number(point[1]),
            Number(point[0])
          ] as LatLngPoint
      );
  }

  /*
   * Legacy Google Directions response.
   */
  const decodedPoints: LatLngPoint[] =
    [];

  const legs = Array.isArray(
    route.legs
  )
    ? route.legs
    : [];

  legs.forEach((leg: any) => {
    const steps = Array.isArray(
      leg?.steps
    )
      ? leg.steps
      : [];

    steps.forEach((step: any) => {
      const encoded =
        step?.polyline?.points;

      if (!encoded) {
        return;
      }

      const stepPoints =
        decodeGooglePolyline(
          encoded
        );

      decodedPoints.push(
        ...stepPoints
      );
    });
  });

  /*
   * Also support modern Google route-level
   * encoded polyline structures.
   */
  const routeEncoded =
    route?.polyline
      ?.encodedPolyline;

  if (
    decodedPoints.length === 0 &&
    routeEncoded
  ) {
    return decodeGooglePolyline(
      routeEncoded
    );
  }

  return decodedPoints;
};

/*
 * Sample points along each road segment.
 *
 * This prevents a single isolated road coordinate from
 * triggering a false route match.
 */
const sampleRoadPolyline = (
  roadPoints: LatLngPoint[]
): LatLngPoint[] => {
  if (
    roadPoints.length <= 1
  ) {
    return roadPoints;
  }

  const samples: LatLngPoint[] =
    [];

  for (
    let i = 0;
    i < roadPoints.length - 1;
    i += 1
  ) {
    const start =
      roadPoints[i];

    const end =
      roadPoints[i + 1];

    const segmentLength =
      haversineDistanceMeters(
        start,
        end
      );

    /*
     * Approximately one sample every 50m,
     * with at least 3 samples per segment.
     */
    const sampleCount =
      Math.max(
        3,
        Math.ceil(
          segmentLength / 50
        )
      );

    for (
      let j = 0;
      j < sampleCount;
      j += 1
    ) {
      const ratio =
        j /
        (sampleCount - 1);

      samples.push([
        start[0] +
          (end[0] - start[0]) *
            ratio,
        start[1] +
          (end[1] - start[1]) *
            ratio
      ]);
    }
  }

  return samples;
};

/*
 * Count how much of a road lies close to the route.
 */
const countRoadSamplesNearRoute = (
  roadPoints: LatLngPoint[],
  routePoints: LatLngPoint[]
) => {
  const samples =
    sampleRoadPolyline(
      roadPoints
    );

  let count = 0;

  for (const sample of samples) {
    const distance =
      pointToPolylineDistanceMeters(
        sample,
        routePoints
      );

    if (
      distance <=
      ROUTE_RELEVANCE_THRESHOLD_METERS
    ) {
      count += 1;
    }
  }

  return count;
};

/*
 * Count how much of the active route passes close to
 * the closed road.
 */
const countRoutePointsNearRoad = (
  roadPoints: LatLngPoint[],
  routePoints: LatLngPoint[]
) => {
  let count = 0;

  for (
    const routePoint of routePoints
  ) {
    const distance =
      pointToPolylineDistanceMeters(
        routePoint,
        roadPoints
      );

    if (
      distance <=
      ROUTE_RELEVANCE_THRESHOLD_METERS
    ) {
      count += 1;
    }
  }

  return count;
};

/*
 * ============================================================
 * FINAL ROUTE RELEVANCE DECISION
 * ============================================================
 */
const roadAffectsActiveRoute = (
  road: RoadSegment | undefined,
  directionsData: any,
  routeIndex = 0
) => {
  /*
   * ============================================================
   * SAFETY RULE
   * ============================================================
   *
   * A road is considered route-affecting only when:
   *
   * 1. The active route has valid geometry.
   * 2. The closed road has valid geometry.
   * 3. The two geometries are actually touching or extremely
   *    close to each other.
   *
   * We intentionally avoid a large proximity radius because
   * nearby roads/intersections must NOT trigger a false alert.
   */

  if (
    !road ||
    !Array.isArray(road.coordinates) ||
    road.coordinates.length < 2
  ) {
    console.log(
      'GatiRaksha: Route-impact check failed because closed road geometry is unavailable.',
      {
        roadId: road?.id,
        roadName: road?.name
      }
    );

    return false;
  }

  const routePoints =
    extractRoutePoints(
      directionsData,
      routeIndex
    );

  /*
   * No route geometry = never guess.
   */
  if (routePoints.length < 2) {
    console.log(
      'GatiRaksha: Route-impact check failed because active route geometry is unavailable.',
      {
        roadId: road.id,
        roadName: road.name
      }
    );

    return false;
  }

  const roadPoints =
    road.coordinates;

  /*
   * ============================================================
   * STEP 1 — FIND MINIMUM ROAD → ROUTE DISTANCE
   * ============================================================
   */

  let minimumRoadToRouteDistance =
    Infinity;

  for (
    const roadPoint of sampleRoadPolyline(
      roadPoints
    )
  ) {
    const distance =
      pointToPolylineDistanceMeters(
        roadPoint,
        routePoints
      );

    if (
      distance <
      minimumRoadToRouteDistance
    ) {
      minimumRoadToRouteDistance =
        distance;
    }
  }

  /*
   * ============================================================
   * STEP 2 — EXACT / VERY CLOSE GEOMETRY MATCH
   * ============================================================
   *
   * This is important for roads such as AB Road.
   *
   * AB Road contains:
   *
   * [22.7533, 75.8937]
   *
   * and the active route also contains:
   *
   * [22.7533, 75.8937]
   *
   * Therefore the road is directly connected to the route.
   *
   * We use a SMALL threshold here so that unrelated roads
   * such as Airport Road do not get accepted simply because
   * they are somewhere near the route.
   */

  const EXACT_ROUTE_MATCH_THRESHOLD_METERS = 15;

  let exactGeometryMatch = false;

  for (
    const roadPoint of roadPoints
  ) {
    const distance =
      pointToPolylineDistanceMeters(
        roadPoint,
        routePoints
      );

    if (
      distance <=
      EXACT_ROUTE_MATCH_THRESHOLD_METERS
    ) {
      exactGeometryMatch = true;
      break;
    }
  }

  if (exactGeometryMatch) {
    console.log(
      'GatiRaksha: Road confirmed as route-affecting by direct geometry match.',
      {
        roadId: road.id,
        roadName: road.name,
        minimumDistanceMeters:
          Math.round(
            minimumRoadToRouteDistance
          )
      }
    );

    return true;
  }

  /*
   * ============================================================
   * STEP 3 — STANDARD PROXIMITY CHECK
   * ============================================================
   *
   * If there is no direct geometry match, use the existing
   * two-way geometry check.
   */

  if (
    minimumRoadToRouteDistance >
    ROUTE_RELEVANCE_THRESHOLD_METERS
  ) {
    console.log(
      'GatiRaksha: Road rejected because it is too far from the active route.',
      {
        roadId: road.id,
        roadName: road.name,
        minimumDistanceMeters:
          Math.round(
            minimumRoadToRouteDistance
          )
      }
    );

    return false;
  }

  const roadSamplesNearRoute =
    countRoadSamplesNearRoute(
      roadPoints,
      routePoints
    );

  const routePointsNearRoad =
    countRoutePointsNearRoad(
      roadPoints,
      routePoints
    );

  /*
   * ============================================================
   * STEP 4 — STRONG GEOMETRY MATCH
   * ============================================================
   */

  if (
    roadSamplesNearRoute >=
      MIN_CLOSE_GEOMETRY_POINTS &&
    routePointsNearRoad >=
      MIN_CLOSE_GEOMETRY_POINTS
  ) {
    console.log(
      'GatiRaksha: Road confirmed as route-affecting.',
      {
        roadId: road.id,
        roadName: road.name,
        minimumDistanceMeters:
          Math.round(
            minimumRoadToRouteDistance
          ),
        roadSamplesNearRoute,
        routePointsNearRoad
      }
    );

    return true;
  }

  /*
   * ============================================================
   * NOT RELEVANT
   * ============================================================
   */

  console.log(
    'GatiRaksha: Road is NOT route-affecting.',
    {
      roadId: road.id,
      roadName: road.name,
      minimumDistanceMeters:
        Math.round(
          minimumRoadToRouteDistance
        ),
      roadSamplesNearRoute,
      routePointsNearRoad
    }
  );

  return false;
};
export const CivilianApp: React.FC<
  CivilianAppProps
> = ({
  roads,
  incidents,
  notifications,
  junctions = [],
  constructions = []
}) => {
  const { user, logout } =
    useAuth();

  const [origin, setOrigin] =
    useState(
      'Vijay Nagar Square'
    );

  const [
    destination,
    setDestination
  ] = useState(
    'Rajwada City Center'
  );

  const [
    showOriginSuggestions,
    setShowOriginSuggestions
  ] = useState(false);

  const [
    showDestSuggestions,
    setShowDestSuggestions
  ] = useState(false);

  const [
    autoRerouteEnabled,
    setAutoRerouteEnabled
  ] = useState(true);

  const [
    activeAlert,
    setActiveAlert
  ] =
    useState<SystemNotification | null>(
      null
    );

  const [
    toastBanner,
    setToastBanner
  ] =
    useState<string | null>(
      null
    );

  const [
    showRerouteModal,
    setShowRerouteModal
  ] = useState(false);

  const [
    routeSwitched,
    setRouteSwitched
  ] = useState(false);

  const [
    selectedRouteIndex,
    setSelectedRouteIndex
  ] = useState(0);

  /*
   * Explicit active-route object used by the map.
   * Keeping this separate from the route index prevents a stale
   * directionsData render from leaving the map on the old route
   * after a manual reroute.
   */
  const [
    activeRoute,
    setActiveRoute
  ] = useState<any>(null);

  const [
    alertRoadName,
    setAlertRoadName
  ] =
    useState<string | null>(
      null
    );

  const [
    alertReason,
    setAlertReason
  ] =
    useState<string | null>(
      null
    );

  const [
    alertTitle,
    setAlertTitle
  ] = useState(
    'ROAD CLOSURE ALERT'
  );

  const [
    alertMessage,
    setAlertMessage
  ] = useState(
    'Authorities have reported a road closure affecting your route.'
  );

  const [
    showReportModal,
    setShowReportModal
  ] = useState(false);

  const [
    reportType,
    setReportType
  ] =
    useState('ACCIDENT');

  const [
    reportDesc,
    setReportDesc
  ] = useState('');

  const [
    reportSubmittedSuccess,
    setReportSubmittedSuccess
  ] = useState(false);

  const [
    liveRoads,
    setLiveRoads
  ] =
    useState<RoadSegment[]>(
      roads
    );

  const [
    liveIncidents,
    setLiveIncidents
  ] =
    useState<Incident[]>(
      incidents
    );

  const [
    liveNotifications,
    setLiveNotifications
  ] =
    useState<
      SystemNotification[]
    >(notifications);

  const [
    socketStatus,
    setSocketStatus
  ] = useState<
    'connected' |
    'reconnecting' |
    'disconnected'
  >('disconnected');

  /*
   * ============================================================
   * IMPORTANT REFS
   * ============================================================
   *
   * Socket.IO listeners are created once.
   *
   * React state captured by a [] effect can therefore become
   * stale.
   *
   * These refs always contain the latest values.
   */

  const liveRoadsRef =
    useRef<RoadSegment[]>(
      roads
    );

  const activeDirectionsRef =
    useRef<any>(null);

  const selectedRouteIndexRef =
    useRef(0);

  const originRef =
    useRef(origin);

  const destinationRef =
    useRef(destination);

  const autoRerouteRef =
    useRef(autoRerouteEnabled);

  const lastRealtimeAlertRef =
    useRef<string | null>(
      null
    );

  useEffect(() => {
    selectedRouteIndexRef.current =
      selectedRouteIndex;
  }, [selectedRouteIndex]);

  useEffect(() => {
    autoRerouteRef.current =
      autoRerouteEnabled;
  }, [
    autoRerouteEnabled
  ]);

  useEffect(() => {
    originRef.current =
      origin;
  }, [origin]);

  useEffect(() => {
    destinationRef.current =
      destination;
  }, [
    destination
  ]);

  useEffect(() => {
    liveRoadsRef.current =
      liveRoads;
  }, [liveRoads]);

  /*
   * ============================================================
   * SOCKET CONNECTION STATUS
   * ============================================================
   */
  useEffect(() => {
    const socket =
      ApiService.getSocket();

    const handleConnect = () => {
      setSocketStatus(
        'connected'
      );
    };

    const handleDisconnect =
      () => {
        setSocketStatus(
          socket.active
            ? 'reconnecting'
            : 'disconnected'
        );
    };

    const handleConnectError =
      () => {
        setSocketStatus(
          'reconnecting'
        );
      };

    const handleReconnectAttempt =
      () => {
        setSocketStatus(
          'reconnecting'
        );
      };

    const handleReconnectFailed =
      () => {
        setSocketStatus(
          'disconnected'
        );
      };

    setSocketStatus(
      socket.connected
        ? 'connected'
        : 'reconnecting'
    );

    socket.on(
      'connect',
      handleConnect
    );

    socket.on(
      'disconnect',
      handleDisconnect
    );

    socket.on(
      'connect_error',
      handleConnectError
    );

    socket.io.on(
      'reconnect_attempt',
      handleReconnectAttempt
    );

    socket.io.on(
      'reconnect_failed',
      handleReconnectFailed
    );

    return () => {
      socket.off(
        'connect',
        handleConnect
      );

      socket.off(
        'disconnect',
        handleDisconnect
      );

      socket.off(
        'connect_error',
        handleConnectError
      );

      socket.io.off(
        'reconnect_attempt',
        handleReconnectAttempt
      );

      socket.io.off(
        'reconnect_failed',
        handleReconnectFailed
      );
    };
  }, []);

  useEffect(() => {
    setLiveRoads(roads);
    liveRoadsRef.current =
      roads;

    setLiveIncidents(
      incidents
    );

    setLiveNotifications(
      notifications
    );
  }, [
    roads,
    incidents,
    notifications
  ]);

  /*
   * ============================================================
   * ROUTE PLANNER
   * ============================================================
   */

  const [
    directionsData,
    setDirectionsData
  ] =
    useState<any>(null);

  const [
    directionsError,
    setDirectionsError
  ] =
    useState<string | null>(
      null
    );

  const [
    loadingDirections,
    setLoadingDirections
  ] =
    useState(false);

  const normalizeDirectionsData = (
    data: any
  ) => {
    const rawRoutes = Array.isArray(
      data?.routes
    )
      ? data.routes
      : [];

    const routes = rawRoutes.map(
      (route: any, index: number) => ({
        ...route,
        pathPoints: extractRoutePoints(
          {
            routes: [route],
            pathPoints: route?.pathPoints
          },
          0
        ),
        routeIndex: index
      })
    );

    return {
      ...data,
      routes
    };
  };

  const fetchDirectionsRoute =
    async (
      origStr: string,
      destStr: string
    ) => {
      if (
        !origStr ||
        !destStr
      ) {
        return;
      }

      setLoadingDirections(
        true
      );

      setDirectionsError(
        null
      );

      try {
        const rawData =
          await ApiService.getDirections(
            origStr,
            destStr
          );

        const data =
          normalizeDirectionsData(
            rawData
          );

        const firstRoute =
          data?.routes?.[0] || null;

        setDirectionsData(
          data
        );

        selectedRouteIndexRef.current = 0;
        setSelectedRouteIndex(0);

        setActiveRoute(
          firstRoute
        );

        activeDirectionsRef.current =
          data;

        console.log(
          'GatiRaksha: Active route updated',
          {
            origin:
              origStr,
            destination:
              destStr,
            routePoints:
              extractRoutePoints(
                data,
                0
              )
          }
        );
      } catch (err: any) {
        console.error(
          'Failed to fetch directions route:',
          err
        );

        setDirectionsError(
          err.message ||
            'Failed to query directions engine'
        );

        setDirectionsData(
          null
        );

        activeDirectionsRef.current =
          null;
      } finally {
        setLoadingDirections(
          false
        );
      }
    };

  const refreshLiveData =
    async () => {
      try {
        const data =
          await ApiService.getLiveTraffic();

        if (data.roads) {
          liveRoadsRef.current =
            data.roads;

          setLiveRoads(
            data.roads
          );
        }

        if (data.incidents) {
          setLiveIncidents(
            data.incidents
          );
        }

        const notifRes =
          await fetch(
            `${API_BASE}/notifications`
          );

        if (notifRes.ok) {
          const notifData =
            await notifRes.json();

          if (
            notifData.notifications
          ) {
            setLiveNotifications(
              notifData.notifications
            );
          }
        }
      } catch (err) {
        console.error(
          'Error refreshing live traffic data:',
          err
        );
      }
    };

  useEffect(() => {
    fetchDirectionsRoute(
      origin,
      destination
    );

    refreshLiveData();

    const pollInterval =
      setInterval(() => {
        refreshLiveData();
      }, 5000);

    return () =>
      clearInterval(
        pollInterval
      );
  }, []);

  const handleRoutePlannerSubmit =
    (
      e: React.FormEvent
    ) => {
      e.preventDefault();

      setRouteSwitched(
        false
      );

      setSelectedRouteIndex(0);
      setActiveRoute(null);

      fetchDirectionsRoute(
        origin,
        destination
      );
    };

  const handleSelectOrigin = (
    hub: string
  ) => {
    setOrigin(hub);

    setShowOriginSuggestions(
      false
    );

    setRouteSwitched(
      false
    );

    setSelectedRouteIndex(0);
    setActiveRoute(null);

    fetchDirectionsRoute(
      hub,
      destination
    );
  };

  const handleSelectDest = (
    hub: string
  ) => {
    setDestination(hub);

    setShowDestSuggestions(
      false
    );

    setRouteSwitched(
      false
    );

    setSelectedRouteIndex(0);
    setActiveRoute(null);

    fetchDirectionsRoute(
      origin,
      hub
    );
  };

  /*
   * ============================================================
   * REAL OSRM REROUTING
   * ============================================================
   *
   * Recalculate the current journey through OSRM and select the
   * best available route that does not intersect the affected
   * GatiRaksha road corridor.
   */
  const activateBestAlternativeRoute =
    async (
      affectedRoad?: RoadSegment
    ) => {
      try {
        const rawData =
          await ApiService.getDirections(
            originRef.current,
            destinationRef.current
          );

        const data =
          normalizeDirectionsData(
            rawData
          );

        const routes =
          Array.isArray(
            data?.routes
          )
            ? data.routes
            : [];

        if (
          routes.length === 0
        ) {
          return false;
        }

        const candidateRoutes: Array<{
          route: any;
          index: number;
        }> =
          routes
            .map(
              (
                route: any,
                index: number
              ): {
                route: any;
                index: number;
              } => ({
                route,
                index
              })
            )
            .filter(
              ({
                index
              }: {
                route: any;
                index: number;
              }) =>
                index !==
                selectedRouteIndexRef.current
            );

        const safeRoutes =
          affectedRoad
            ? candidateRoutes.filter(
                ({
                  route
                }) =>
                  !roadAffectsActiveRoute(
                    affectedRoad,
                    {
                      ...data,
                      routes: [
                        route
                      ]
                    },
                    0
                  )
              )
            : candidateRoutes;

        /*
         * If no alternative is available, do not pretend that
         * rerouting succeeded.
         */
        if (
          safeRoutes.length === 0
        ) {
          console.warn(
            'GatiRaksha: No safe OSRM alternative route was found.'
          );

          return false;
        }

        /*
         * Choose the available safe route with the shortest
         * OSRM duration.
         */
        safeRoutes.sort(
          (
            a: {
              route: any;
              index: number;
            },
            b: {
              route: any;
              index: number;
            }
          ) =>
            Number(
              a.route?.duration ||
                Infinity
            ) -
            Number(
              b.route?.duration ||
                Infinity
            )
        );

        const selected =
          safeRoutes[0];

        const selectedRoute = {
          ...(data?.routes?.[selected.index] ||
            selected.route),
          pathPoints:
            extractRoutePoints(
              data,
              selected.index
            ),
          routeIndex:
            selected.index
        };

        const nextDirectionsData = {
          ...data,
          routes:
            data.routes.map(
              (r: any, i: number) =>
                i === selected.index
                  ? selectedRoute
                  : r
            )
        };

        setDirectionsData(
          nextDirectionsData
        );

        activeDirectionsRef.current =
          nextDirectionsData;

        selectedRouteIndexRef.current =
          selected.index;

        setSelectedRouteIndex(
          selected.index
        );

        setActiveRoute(
          selectedRoute
        );

        setRouteSwitched(
          selected.index !== 0
        );

        console.log(
          'GatiRaksha: Alternate route activated',
          {
            routeIndex:
              selected.index,
            route: selectedRoute,
            routePoints:
              extractRoutePoints(
                data,
                selected.index
              )
          }
        );

        return true;
      } catch (error) {
        console.error(
          'GatiRaksha: OSRM rerouting failed:',
          error
        );

        return false;
      }
    };

  /*
   * ============================================================
   * REAL-TIME ADMIN -> USER SOCKET.IO SYSTEM
   * ============================================================
   */
  useEffect(() => {
    const socket =
      ApiService.getSocket();

    const showRealtimeAlert = ({
      title,
      message,
      roadName,
      reason,
      notification,
      alertKey,
      shouldReroute = true,
      affectedRoad
    }: {
      title: string;
      message: string;
      roadName?: string;
      reason?: string;
      notification?: SystemNotification;
      alertKey: string;
      shouldReroute?: boolean;
      affectedRoad?: RoadSegment;
    }) => {
      if (
        lastRealtimeAlertRef.current ===
        alertKey
      ) {
        return;
      }

      lastRealtimeAlertRef.current =
        alertKey;

      if (notification) {
        setActiveAlert(
          notification
        );
      }

      setAlertTitle(
        title
      );

      setAlertMessage(
        message
      );

      setAlertRoadName(
        roadName || null
      );

      setAlertReason(
        reason || null
      );

      setToastBanner(
        roadName
          ? `${title}: ${roadName}${
              reason
                ? ` — ${reason}`
                : ''
            }`
          : message
      );

      if (shouldReroute) {
        setShowRerouteModal(
          true
        );

        if (
          autoRerouteRef.current
        ) {
          void activateBestAlternativeRoute(
            affectedRoad
          ).then(
            (
              rerouted
            ) => {
              if (
                rerouted
              ) {
                setShowRerouteModal(
                  false
                );

                setToastBanner(
                  affectedRoad
                    ? `Automatically rerouted to avoid ${affectedRoad.name}.`
                    : 'Automatically switched to the best available OSRM route.'
                );
              }
            }
          );
        }
      }
    };

    /*
     * ==========================================================
     * INITIAL SOCKET SYNCHRONIZATION
     * ==========================================================
     */
    socket.on(
      'traffic.init',
      (data: any) => {
        if (data.roads) {
          liveRoadsRef.current =
            data.roads;

          setLiveRoads(
            data.roads
          );
        }

        if (data.incidents) {
          setLiveIncidents(
            data.incidents
          );
        }

        if (
          data.notifications
        ) {
          setLiveNotifications(
            data.notifications
          );
        }
      }
    );

    /*
     * ==========================================================
     * GENERAL TRAFFIC UPDATE
     * ==========================================================
     */
    socket.on(
      'traffic.updated',
      (data: any) => {
        if (data.roads) {
          liveRoadsRef.current =
            data.roads;

          setLiveRoads(
            data.roads
          );
        }
      }
    );

    /*
     * ==========================================================
     * GENERAL ALERT BROADCAST
     * ==========================================================
     *
     * CRITICAL CHANGE:
     *
     * A road closure already has its own `road.closed` event.
     *
     * Therefore a ROAD CLOSED notification is NOT allowed to
     * independently trigger an alert here.
     *
     * Otherwise:
     *
     * road.closed -> alert
     * alert.broadcast -> alert again
     *
     * and the second path could bypass route filtering.
     */
    socket.on(
      'alert.broadcast',
      (data: {
        notification: SystemNotification;
      }) => {
        const notification =
          data?.notification;

        if (!notification) {
          return;
        }

        const roadId =
          notification.affectedRoadId ||
          '';

        const notificationTitle =
          (
            notification.title ||
            ''
          ).toUpperCase();

        /*
         * ROAD CLOSURE ALERTS MUST ONLY BE HANDLED
         * BY road.closed.
         */
        const isRoadClosureNotification =
          notificationTitle.includes(
            'ROAD CLOSED'
          ) ||
          notificationTitle.includes(
            'ROAD REOPENED'
          ) ||
          notificationTitle.includes(
            'TRAFFIC DIVERSION APPROVED'
          );

        if (
          isRoadClosureNotification
        ) {
          console.log(
            'GatiRaksha: Ignoring duplicate road-closure alert.broadcast. road.closed handles route filtering.',
            {
              roadId,
              title:
                notification.title
            }
          );

          refreshLiveData();
          return;
        }

        /*
         * Other road-specific alerts, such as incidents,
         * still need route relevance checking.
         */
        if (roadId) {
          const affectedRoad =
            liveRoadsRef.current.find(
              (road) =>
                road.id ===
                roadId
            );

          if (!affectedRoad) {
            console.log(
              'GatiRaksha: Ignoring road-specific alert because road was not found:',
              roadId
            );

            refreshLiveData();
            return;
          }

          const affectsCurrentRoute =
            roadAffectsActiveRoute(
              affectedRoad,
              activeDirectionsRef.current,
              selectedRouteIndexRef.current
            );

          console.log(
            'GatiRaksha alert.broadcast route check:',
            {
              roadId,
              roadName:
                affectedRoad.name,
              affectsCurrentRoute,
              origin:
                originRef.current,
              destination:
                destinationRef.current
            }
          );

          if (
            !affectsCurrentRoute
          ) {
            console.log(
              'GatiRaksha: Ignoring unrelated road alert:',
              affectedRoad.name
            );

            refreshLiveData();
            return;
          }
        }

        const affectedRoad =
          roadId
            ? liveRoadsRef.current.find(
                (road) =>
                  road.id === roadId
              )
            : undefined;

        const roadName =
          affectedRoad?.name ||
          roadId ||
          'Affected corridor';

        const alertKey =
          notification.id ||
          `${notification.title}-${notification.message}-${notification.affectedRoadId || ''}`;

        if (
          lastRealtimeAlertRef.current ===
          alertKey
        ) {
          refreshLiveData();
          return;
        }

        showRealtimeAlert({
          title:
            notification.title ||
            'TRAFFIC ALERT',

          message:
            notification.message ||
            'Authorities have issued a live traffic alert.',

          roadName,

          reason:
            notification.message,

          notification,

          alertKey,

          shouldReroute:
            notification.type ===
              'CRITICAL' ||
            notification.type ===
              'HIGH',

          affectedRoad
        });

        refreshLiveData();
      }
    );

    /*
     * ==========================================================
     * ADMIN CLOSED ROAD
     * ==========================================================
     *
     * THIS IS THE MAIN BUG FIX.
     */
    socket.on(
      'road.closed',
      (data: any) => {
        const roadId =
          data?.roadId ||
          data?.road?.id ||
          '';

        const roadName =
          data?.road?.name ||
          data?.roadName ||
          data?.notification
            ?.affectedRoadId ||
          roadId ||
          'Road';

        const reason =
          data?.reason ||
          data?.notification
            ?.message ||
          'Road closed by authorities';

        const notification =
          data?.notification as
            | SystemNotification
            | undefined;

        const alertKey =
          notification?.id ||
          `road-closed-${roadId}-${roadName}-${reason}`;

        /*
         * ======================================================
         * UPDATE THE LIVE ROAD DATA
         * ======================================================
         */
        if (data?.road) {
          liveRoadsRef.current =
            liveRoadsRef.current.map(
              (road) =>
                road.id ===
                data.road.id
                  ? {
                      ...road,
                      ...data.road,
                      isClosed: true
                    }
                  : road
            );

          setLiveRoads(
            liveRoadsRef.current
          );
        }

        /*
         * ======================================================
         * GET THE ACTUAL CLOSED ROAD
         * ======================================================
         */
        const closedRoad =
          data?.road ||
          liveRoadsRef.current.find(
            (road) =>
              road.id ===
              roadId
          );

        /*
         * ======================================================
         * CURRENT ACTIVE ROUTE
         * ======================================================
         */
        const activeRouteData =
          activeDirectionsRef.current;

        const activeRoutePoints =
          extractRoutePoints(
            activeRouteData
          );

        /*
         * ======================================================
         * ROUTE RELEVANCE
         * ======================================================
         */
        const affectsCurrentRoute =
          roadAffectsActiveRoute(
            closedRoad,
            activeRouteData,
            selectedRouteIndexRef.current
          );

        /*
         * ======================================================
         * DETAILED DEBUG LOG
         * ======================================================
         *
         * Keep this for the test.
         */
        console.log(
          '================================================'
        );

        console.log(
          'GATIRAKSHA ROUTE CLOSURE DEBUG'
        );

        console.log(
          'Closed Road ID:',
          roadId
        );

        console.log(
          'Closed Road Name:',
          roadName
        );

        console.log(
          'Closed Road Object:',
          closedRoad
        );

        console.log(
          'Closed Road Coordinates:',
          closedRoad?.coordinates
        );

        console.log(
          'Current Origin:',
          originRef.current
        );

        console.log(
          'Current Destination:',
          destinationRef.current
        );

        console.log(
          'Active Directions Data:',
          activeRouteData
        );

        console.log(
          'Active Route Points:',
          activeRoutePoints
        );

        console.log(
          'AFFECTS CURRENT ROUTE:',
          affectsCurrentRoute
        );

        console.log(
          '================================================'
        );

        /*
         * ======================================================
         * IMPORTANT SAFETY BEHAVIOUR
         * ======================================================
         *
         * If we cannot prove that the road affects the route,
         * we DO NOT show an alert.
         */
        if (
          !closedRoad ||
          !affectsCurrentRoute
        ) {
          console.log(
            'GatiRaksha: Closure IGNORED because it does NOT affect the active route:',
            roadName
          );

          refreshLiveData();

          return;
        }

        /*
         * ======================================================
         * ROUTE IS ACTUALLY AFFECTED
         * ======================================================
         */
        console.log(
          'GatiRaksha: Closure DOES affect current route:',
          roadName
        );

        showRealtimeAlert({
          title:
            'ROAD CLOSED',

          message:
            data?.notification
              ?.message ||
            `${roadName} has been closed by traffic authorities.`,

          roadName,

          reason,

          notification,

          alertKey,

          shouldReroute: true,

          affectedRoad: closedRoad
        });

        refreshLiveData();
      }
    );

    /*
     * ==========================================================
     * ADMIN REOPENED ROAD
     * ==========================================================
     */
    socket.on(
      'road.opened',
      (data: any) => {
        const roadName =
          data?.road?.name ||
          data?.roadName ||
          data?.roadId ||
          'Road';

        const reason =
          data?.reason ||
          'Road reopened by authorities';

        setToastBanner(
          `ROAD REOPENED: ${roadName} — ${reason}`
        );

        setActiveAlert(
          null
        );

        setAlertRoadName(
          null
        );

        setAlertReason(
          null
        );

        refreshLiveData();
      }
    );

    /*
     * ==========================================================
     * NEW INCIDENT
     * ==========================================================
     */
    socket.on(
      'incident.created',
      (data: any) => {
        const inc =
          data?.incident;

        if (!inc) {
          return;
        }

        if (data?.notification) {
          refreshLiveData();
          return;
        }

        const title =
          inc.title ||
          'Live Incident Reported';

        const roadName =
          inc.roadName ||
          inc.roadId ||
          'Affected corridor';

        const locStr =
          inc.location &&
          typeof inc.location
            .lat === 'number' &&
          typeof inc.location
            .lng === 'number'
            ? ` (${inc.location.lat.toFixed(
                4
              )}, ${inc.location.lng.toFixed(
                4
              )})`
            : '';

        const message =
          inc.description ||
          `${title} reported on ${roadName}.`;

        const alertKey =
          `incident-${
            inc.id ||
            `${title}-${roadName}`
          }`;

        /*
         * If the incident is tied to a road, make sure it
         * actually affects the active route.
         */
        const incidentRoad =
          inc.roadId
            ? liveRoadsRef.current.find(
                (road) =>
                  road.id ===
                  inc.roadId
              )
            : undefined;

        if (
          incidentRoad &&
          !roadAffectsActiveRoute(
            incidentRoad,
            activeDirectionsRef.current,
            selectedRouteIndexRef.current
          )
        ) {
          console.log(
            'GatiRaksha: Ignoring incident outside active route:',
            incidentRoad.name
          );

          refreshLiveData();
          return;
        }

        showRealtimeAlert({
          title:
            inc.severity ===
              'CRITICAL' ||
            inc.severity ===
              'HIGH'
              ? 'CRITICAL INCIDENT'
              : 'LIVE INCIDENT',

          message:
            `${message}${locStr}`,

          roadName,

          reason:
            inc.description ||
            undefined,

          alertKey,

          shouldReroute:
            inc.severity ===
              'CRITICAL' ||
            inc.severity ===
              'HIGH',

          affectedRoad:
            incidentRoad
        });

        refreshLiveData();
      }
    );

    /*
     * Existing incident updated.
     */
    socket.on(
      'incident.updated',
      (data: any) => {
        const inc =
          data?.incident;

        if (!inc) {
          return;
        }

        if (
          inc.status ===
          'RESOLVED'
        ) {
          setToastBanner(
            `RESOLVED: ${
              inc.title ||
              'Incident'
            } on ${
              inc.roadName ||
              'corridor'
            } cleared by authorities`
          );
        } else {
          setToastBanner(
            `UPDATED INCIDENT: ${
              inc.title ||
              'Incident update'
            } on ${
              inc.roadName ||
              'corridor'
            }`
          );
        }

        refreshLiveData();
      }
    );

    /*
     * Incident deleted.
     */
    socket.on(
      'incident.deleted',
      () => {
        setToastBanner(
          'INCIDENT REMOVED: Incident record cleared by authority'
        );

        refreshLiveData();
      }
    );

    return () => {
      socket.off(
        'traffic.init'
      );

      socket.off(
        'traffic.updated'
      );

      socket.off(
        'alert.broadcast'
      );

      socket.off(
        'road.closed'
      );

      socket.off(
        'road.opened'
      );

      socket.off(
        'incident.created'
      );

      socket.off(
        'incident.updated'
      );

      socket.off(
        'incident.deleted'
      );
    };
  }, []);

  /*
   * ============================================================
   * CIVILIAN REPORT
   * ============================================================
   */
  const handleReportSubmit =
    async (
      e: React.FormEvent
    ) => {
      e.preventDefault();

      try {
        await ApiService.submitCivilianReport(
          {
            incidentType:
              reportType,

            description:
              reportDesc,

            roadName:
              origin ||
              'Road Corridor',

            location: {
              lat: 22.7420,
              lng: 75.8900
            }
          }
        );

        setReportSubmittedSuccess(
          true
        );

        refreshLiveData();

        setTimeout(() => {
          setReportSubmittedSuccess(
            false
          );

          setShowReportModal(
            false
          );

          setReportDesc('');
        }, 2000);
      } catch (e) {
        console.error(e);
      }
    };

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col font-sans select-none">

      {/* ============================================================
          REAL-TIME ALERT BANNER
      ============================================================ */}

      {toastBanner && (
        <div className="sticky top-0 z-40 px-3 pt-2 pointer-events-none">

          <div className="mx-auto max-w-5xl bg-slate-950/95 backdrop-blur-md border border-red-500/50 rounded-xl shadow-2xl overflow-hidden pointer-events-auto">

            <div className="flex items-center gap-3 px-4 py-3">

              <div className="w-9 h-9 rounded-full bg-red-500/15 border border-red-500/40 flex items-center justify-center flex-shrink-0">
                <AlertTriangle className="w-5 h-5 text-red-400" />
              </div>

              <div className="flex-1 min-w-0">

                <div className="flex items-center gap-2 mb-0.5">

                  <span className="text-[10px] font-extrabold uppercase tracking-wider text-red-400">
                    LIVE TRAFFIC ALERT
                  </span>

                  <span className="text-[9px] font-bold px-1.5 py-0.5 rounded bg-red-500/15 text-red-400 border border-red-500/30">
                    REAL-TIME
                  </span>

                </div>

                <p className="text-xs sm:text-sm text-white font-semibold truncate">
                  {toastBanner}
                </p>

              </div>

              <button
                type="button"
                onClick={() =>
                  setToastBanner(
                    null
                  )
                }
                aria-label="Dismiss traffic alert"
                className="w-8 h-8 rounded-lg flex items-center justify-center text-slate-400 hover:text-white hover:bg-slate-800 transition flex-shrink-0"
              >
                ✕
              </button>

            </div>

            <div className="h-0.5 bg-gradient-to-r from-red-500 via-amber-400 to-red-500" />

          </div>
        </div>
      )}

      {/* Civilian Top Bar */}

      <header className="bg-slate-900 border-b border-slate-800 px-4 py-3 flex items-center justify-between sticky top-0 z-30 shadow-md">

        <div className="flex items-center space-x-2">

          <img
            src="/gatiraksha-logo.png"
            alt="GatiRaksha Logo"
            className="w-8 h-8 rounded-lg border border-emerald-500/40 object-cover shadow-md"
          />

          <div>

            <h1 className="font-extrabold text-sm text-white tracking-wide uppercase font-sans flex items-center gap-1.5">

              <span className="text-emerald-400">
                GatiRaksha
              </span>

              Companion

            </h1>

            <p className="text-[10px] text-slate-400">
              Smart Commuter Navigation & Live Incident Platform
            </p>

          </div>

        </div>

        <div className="flex items-center space-x-3">

          <div
            className="hidden sm:flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-slate-800 border border-slate-700"
            title={
              socketStatus ===
              'connected'
                ? 'Real-time connection active'
                : socketStatus ===
                  'reconnecting'
                ? 'Trying to reconnect to real-time server'
                : 'Real-time connection unavailable'
            }
          >

            <span
              className={`w-2 h-2 rounded-full ${
                socketStatus ===
                'connected'
                  ? 'bg-emerald-400'
                  : socketStatus ===
                    'reconnecting'
                  ? 'bg-amber-400 animate-pulse'
                  : 'bg-red-400'
              }`}
            />

            <span
              className={`text-[10px] font-bold ${
                socketStatus ===
                'connected'
                  ? 'text-emerald-400'
                  : socketStatus ===
                    'reconnecting'
                  ? 'text-amber-400'
                  : 'text-red-400'
              }`}
            >
              {socketStatus ===
              'connected'
                ? 'LIVE'
                : socketStatus ===
                  'reconnecting'
                ? 'RECONNECTING'
                : 'OFFLINE'}
            </span>

          </div>

          <button
            onClick={() =>
              setShowReportModal(
                true
              )
            }
            className="text-xs bg-amber-600 hover:bg-amber-500 text-white px-3 py-1.5 rounded-lg font-bold flex items-center space-x-1.5 shadow"
          >

            <AlertTriangle className="w-3.5 h-3.5" />

            <span>
              Report Incident
            </span>

          </button>

          <button
            type="button"
            onClick={logout}
            className="text-xs bg-slate-800 hover:bg-red-600 text-white px-3 py-1.5 rounded-lg font-bold flex items-center space-x-1.5 shadow border border-slate-700 hover:border-red-500 transition"
            title="Logout"
          >

            <LogOut className="w-3.5 h-3.5" />

            <span>
              Logout
            </span>

          </button>

        </div>

      </header>

      {/* Main Civilian Navigation Grid */}

      <div className="flex-1 min-h-0 grid grid-cols-1 md:grid-cols-12 relative">

        {/* Floating Route & Navigation Drawer */}

        <div className="md:col-span-4 lg:col-span-3 bg-slate-900/95 border-r border-slate-800 p-4 space-y-4 z-20 flex flex-col justify-between overflow-y-auto">

          <div className="space-y-4">

            {/* ======================================================
                SERIAL 5 — IMPROVED ROUTE PLANNER UI
                ====================================================== */}

            <form
              onSubmit={
                handleRoutePlannerSubmit
              }
              className="bg-slate-950 rounded-xl border border-slate-800 shadow-inner relative overflow-visible"
            >

              <div className="px-4 pt-4 pb-3 border-b border-slate-800">

                <div className="flex items-center justify-between">

                  <div>

                    <span className="text-[10px] font-extrabold text-slate-400 uppercase tracking-[0.15em]">
                      Route Planner
                    </span>

                    <p className="text-[10px] text-slate-500 mt-0.5">
                      Plan your journey
                    </p>

                  </div>

                  <Navigation className="w-4 h-4 text-emerald-400" />

                </div>

              </div>

              <div className="px-4 pt-4">

                <div className="relative">

                  <div className="absolute left-[7px] top-[22px] bottom-[22px] w-px bg-slate-700" />

                  <div className="relative flex items-start gap-3">

                    <div className="relative z-10 mt-1 w-4 h-4 rounded-full border-2 border-emerald-400 bg-slate-950 flex-shrink-0" />

                    <div className="relative flex-1">

                      <label className="block text-[9px] font-bold uppercase tracking-wider text-emerald-400 mb-1">
                        From
                      </label>

                      <input
                        type="text"
                        value={
                          origin
                        }
                        onChange={(e) => {
                          setOrigin(
                            e.target
                              .value
                          );

                          setShowOriginSuggestions(
                            true
                          );
                        }}
                        onFocus={() =>
                          setShowOriginSuggestions(
                            true
                          )
                        }
                        className="w-full bg-slate-900 border border-slate-800 focus:border-emerald-500 rounded-lg px-3 py-2 text-xs text-white font-semibold focus:outline-none transition"
                        placeholder="Starting location"
                      />

                      {showOriginSuggestions && (
                        <div className="absolute left-0 right-0 mt-1 bg-slate-900 border border-slate-700 rounded-lg shadow-2xl z-[60] max-h-36 overflow-y-auto divide-y divide-slate-800 text-xs">

                          {INDORE_HUBS
                            .filter(
                              (
                                h
                              ) =>
                                h
                                  .toLowerCase()
                                  .includes(
                                    origin.toLowerCase()
                                  )
                            )
                            .map(
                              (
                                hub,
                                idx
                              ) => (
                                <button
                                  key={
                                    idx
                                  }
                                  type="button"
                                  onClick={() =>
                                    handleSelectOrigin(
                                      hub
                                    )
                                  }
                                  className="w-full text-left p-2 hover:bg-slate-800 cursor-pointer text-white transition"
                                >
                                  {
                                    hub
                                  }
                                </button>
                              )
                            )}

                        </div>
                      )}

                    </div>

                  </div>

                  <div className="relative flex items-start gap-3 mt-4">

                    <div className="relative z-10 mt-1 w-4 h-4 rounded-full border-2 border-blue-400 bg-slate-950 flex-shrink-0" />

                    <div className="relative flex-1">

                      <label className="block text-[9px] font-bold uppercase tracking-wider text-blue-400 mb-1">
                        To
                      </label>

                      <input
                        type="text"
                        value={
                          destination
                        }
                        onChange={(e) => {
                          setDestination(
                            e.target
                              .value
                          );

                          setShowDestSuggestions(
                            true
                          );
                        }}
                        onFocus={() =>
                          setShowDestSuggestions(
                            true
                          )
                        }
                        className="w-full bg-slate-900 border border-slate-800 focus:border-blue-500 rounded-lg px-3 py-2 text-xs text-white font-semibold focus:outline-none transition"
                        placeholder="Destination"
                      />

                      {showDestSuggestions && (
                        <div className="absolute left-0 right-0 mt-1 bg-slate-900 border border-slate-700 rounded-lg shadow-2xl z-[60] max-h-36 overflow-y-auto divide-y divide-slate-800 text-xs">

                          {INDORE_HUBS
                            .filter(
                              (
                                h
                              ) =>
                                h
                                  .toLowerCase()
                                  .includes(
                                    destination.toLowerCase()
                                  )
                            )
                            .map(
                              (
                                hub,
                                idx
                              ) => (
                                <button
                                  key={
                                    idx
                                  }
                                  type="button"
                                  onClick={() =>
                                    handleSelectDest(
                                      hub
                                    )
                                  }
                                  className="w-full text-left p-2 hover:bg-slate-800 cursor-pointer text-white transition"
                                >
                                  {
                                    hub
                                  }
                                </button>
                              )
                            )}

                        </div>
                      )}

                    </div>

                  </div>

                </div>

              </div>

              <div className="px-4 pt-4 pb-4">

                <button
                  type="submit"
                  disabled={
                    loadingDirections ||
                    !origin.trim() ||
                    !destination.trim()
                  }
                  className="w-full bg-emerald-600 hover:bg-emerald-500 disabled:bg-slate-800 disabled:text-slate-500 disabled:cursor-not-allowed text-white font-bold text-xs py-2.5 rounded-lg shadow transition flex items-center justify-center gap-2 uppercase tracking-wide"
                >

                  {loadingDirections ? (
                    <>
                      <span className="w-3.5 h-3.5 border-2 border-white/30 border-t-white rounded-full animate-spin" />

                      <span>
                        Calculating Live Route...
                      </span>
                    </>
                  ) : (
                    <>
                      <Search className="w-3.5 h-3.5" />

                      <span>
                        Find Optimal Route
                      </span>
                    </>
                  )}

                </button>

              </div>

            </form>

            {directionsError && (
              <div className="bg-red-950/60 border border-red-500/50 p-3 rounded-xl text-xs space-y-1">

                <div className="flex items-center space-x-2 text-red-400 font-bold">

                  <ShieldAlert className="w-4 h-4" />

                  <span>
                    Routing Engine Error
                  </span>

                </div>

                <p className="text-red-300 text-[11px] font-mono">
                  {directionsError}
                </p>

              </div>
            )}

            <div className="flex items-center justify-between bg-slate-950 p-3 rounded-xl border border-slate-800 text-xs">

              <div className="flex items-center space-x-2">

                <GitFork className="w-4 h-4 text-purple-400" />

                <div>

                  <span className="font-bold text-white block">
                    Auto Reroute
                  </span>

                  <span className="text-[10px] text-slate-400">
                    Switch route automatically on block
                  </span>

                </div>

              </div>

              <input
                type="checkbox"
                checked={
                  autoRerouteEnabled
                }
                onChange={(e) =>
                  setAutoRerouteEnabled(
                    e.target
                      .checked
                  )
                }
                className="w-4 h-4 accent-emerald-500 cursor-pointer"
              />

            </div>

            <div className="bg-slate-950 border border-slate-800 rounded-xl p-4 space-y-3 shadow-lg">

              <div className="flex items-center justify-between border-b border-slate-800 pb-2">

                <span className="text-[10px] font-extrabold text-slate-400 uppercase tracking-wider">
                  YOUR ROUTE
                </span>

                <span className="text-xs font-bold text-emerald-400 truncate max-w-[160px]">
                  {origin} →{' '}
                  {destination}
                </span>

              </div>

              <div className="flex items-baseline justify-between">

                <div>

                  <span className="text-2xl font-black text-white font-sans">
                    {directionsData?.routes?.[selectedRouteIndex]?.duration?.text ||
                      directionsData?.duration?.text ||
                      '—'}
                  </span>

                  <span className="text-xs text-slate-400 block">
                    {directionsData?.routes?.[selectedRouteIndex]?.distance?.text ||
                      directionsData?.distance?.text ||
                      '—'}
                  </span>

                </div>

                <div className="text-right">

                  <span className="text-xs font-bold text-cyan-400">
                    OSRM ROUTE
                  </span>

                  <span className="text-[10px] text-slate-400 block">
                    {selectedRouteIndex > 0
                      ? `Alternative ${selectedRouteIndex + 1}`
                      : 'Primary route'}
                  </span>

                </div>

              </div>

              {liveIncidents.some(
                (i) =>
                  i.status ===
                  'ACTIVE'
              ) && (
                <div className="bg-amber-500/10 border border-amber-500/40 p-2.5 rounded-lg flex items-center space-x-2 text-xs text-amber-400">

                  <AlertTriangle className="w-4 h-4 flex-shrink-0 animate-pulse" />

                  <span>
                    Active obstacle / construction zone reported on corridor.
                  </span>

                </div>
              )}

              {Array.isArray(
                directionsData?.routes
              ) &&
              directionsData.routes.length > 1 &&
              !routeSwitched ? (
                <div className="space-y-2">
                  <div className="bg-slate-900/70 border border-slate-700 p-3 rounded-lg">
                    <span className="text-xs font-bold text-cyan-400 block">
                      OSRM ALTERNATIVE ROUTES
                    </span>

                    <span className="text-[11px] text-slate-300">
                      Real alternatives calculated from the OpenStreetMap road network.
                    </span>
                  </div>

                  {directionsData.routes
                    .slice(1)
                    .map(
                      (
                        route: any,
                        index: number
                      ) => {
                        const actualIndex =
                          index + 1;

                        return (
                          <div
                            key={`osrm-alt-${actualIndex}`}
                            className="bg-emerald-950/40 border border-emerald-500/40 p-3 rounded-lg flex items-center justify-between"
                          >
                            <div>
                              <span className="text-xs font-bold text-emerald-400 block">
                                ALTERNATIVE {actualIndex + 1}
                              </span>

                              <span className="text-[11px] text-slate-300">
                                {route.distance?.text ||
                                  '—'}{' '}
                                •{' '}
                                {route.duration?.text ||
                                  '—'}
                              </span>
                            </div>

                            <button
                              type="button"
                              onClick={() => {
                                const selectedRoute =
                                  directionsData?.routes?.[
                                    actualIndex
                                  ];

                                if (!selectedRoute) {
                                  console.warn(
                                    'GatiRaksha: Selected OSRM alternative route was not found.',
                                    {
                                      actualIndex,
                                      routeCount:
                                        directionsData?.routes?.length || 0
                                    }
                                  );
                                  return;
                                }

                                const selectedPathPoints =
                                  extractRoutePoints(
                                    directionsData,
                                    actualIndex
                                  );

                                const renderableSelectedRoute = {
                                  ...selectedRoute,
                                  pathPoints:
                                    selectedPathPoints,
                                  routeIndex:
                                    actualIndex
                                };

                                const nextDirectionsData = {
                                  ...directionsData,
                                  routes:
                                    directionsData.routes.map(
                                      (r: any, i: number) =>
                                        i === actualIndex
                                          ? renderableSelectedRoute
                                          : r
                                    )
                                };

                                selectedRouteIndexRef.current =
                                  actualIndex;

                                setDirectionsData(
                                  nextDirectionsData
                                );

                                setSelectedRouteIndex(
                                  actualIndex
                                );

                                setActiveRoute(
                                  renderableSelectedRoute
                                );

                                setRouteSwitched(
                                  actualIndex !== 0
                                );

                                setToastBanner(
                                  `OSRM alternative route ${actualIndex + 1} activated.`
                                );

                                console.log(
                                  'GatiRaksha: Manual OSRM route activated',
                                  {
                                    routeIndex: actualIndex,
                                    route: selectedRoute,
                                    pathPoints:
                                      selectedRoute.pathPoints?.length || 0
                                  }
                                );
                              }}
                              className="bg-emerald-600 hover:bg-emerald-500 text-white font-extrabold text-[11px] py-1.5 px-3 rounded-lg shadow uppercase"
                            >
                              USE ROUTE
                            </button>
                          </div>
                        );
                      }
                    )}
                </div>
              ) : routeSwitched &&
                directionsData?.routes?.[
                  selectedRouteIndex
                ] ? (
                <div className="bg-emerald-500/10 border border-emerald-500/30 p-2.5 rounded-lg flex items-center space-x-2 text-xs text-emerald-400">
                  <CheckCircle2 className="w-4 h-4 flex-shrink-0" />

                  <span>
                    OSRM alternative route{' '}
                    {selectedRouteIndex + 1}{' '}
                    is active.
                  </span>
                </div>
              ) : null}

            </div>

            <div className="space-y-2">

              <div className="flex items-center justify-between">

                <h3 className="text-xs font-bold text-slate-400 uppercase tracking-wider flex items-center space-x-1">

                  <Bell className="w-3.5 h-3.5 text-amber-400" />

                  <span>
                    Live Route Alerts
                  </span>

                </h3>

                <span className="text-[9px] text-emerald-400 font-bold bg-emerald-500/10 px-2 py-0.5 rounded border border-emerald-500/30">
                  REAL-TIME SYNC
                </span>

              </div>

              {liveNotifications.length ===
                0 &&
              liveIncidents.length ===
                0 ? (
                <div className="bg-slate-950 border border-slate-800 p-3 rounded-xl text-center text-xs text-slate-500">
                  No active incidents or advisories. Corridors clear.
                </div>
              ) : (
                <div className="space-y-2 max-h-64 overflow-y-auto pr-1">

                  {liveNotifications
                    .slice(0, 5)
                    .map((n) => {

                      const isResolved =
                        n.title.includes(
                          'RESOLVED'
                        ) ||
                        n.title.includes(
                          'REOPENED'
                        ) ||
                        n.status ===
                          'RESOLVED';

                      return (
                        <div
                          key={
                            n.id
                          }
                          className={`border p-3 rounded-xl text-xs space-y-1.5 transition-all ${
                            isResolved
                              ? 'bg-emerald-950/20 border-emerald-500/40'
                              : n.type ===
                                'CRITICAL'
                              ? 'bg-red-950/40 border-red-500/50'
                              : 'bg-slate-950 border-slate-800'
                          }`}
                        >

                          <div className="flex items-center justify-between">

                            <span
                              className={`font-bold ${
                                isResolved
                                  ? 'text-emerald-400'
                                  : n.type ===
                                    'CRITICAL'
                                  ? 'text-red-400'
                                  : 'text-amber-400'
                              }`}
                            >
                              {
                                n.title
                              }
                            </span>

                            <span
                              className={`text-[9px] px-1.5 py-0.2 rounded font-bold uppercase border ${
                                isResolved
                                  ? 'bg-emerald-500/20 text-emerald-400 border-emerald-500/40'
                                  : 'bg-amber-500/20 text-amber-400 border-amber-500/40'
                              }`}
                            >
                              {isResolved
                                ? 'RESOLVED'
                                : 'ACTIVE'}
                            </span>

                          </div>

                          <p className="text-slate-300 text-[11px] leading-relaxed">
                            {
                              n.message
                            }
                          </p>

                          <div className="flex items-center justify-between text-[9px] text-slate-500 pt-1 border-t border-slate-800/60">

                            <span>
                              Corridor:{' '}
                              {n.affectedRoadId ||
                                'Citywide'}
                            </span>

                            <span>
                              {n.timestamp
                                ? n.timestamp.slice(
                                    11,
                                    16
                                  )
                                : 'Just now'}
                            </span>

                          </div>

                        </div>
                      );
                    })}

                  {liveIncidents
                    .filter(
                      (
                        inc
                      ) =>
                        !liveNotifications.some(
                          (
                            n
                          ) =>
                            n.incidentId ===
                            inc.id
                        )
                    )
                    .slice(0, 3)
                    .map((inc) => {

                      const isResolved =
                        inc.status ===
                        'RESOLVED';

                      return (
                        <div
                          key={
                            inc.id
                          }
                          className={`border p-3 rounded-xl text-xs space-y-1.5 transition-all ${
                            isResolved
                              ? 'bg-emerald-950/20 border-emerald-500/40'
                              : inc.severity ===
                                'CRITICAL'
                              ? 'bg-red-950/40 border-red-500/50'
                              : 'bg-slate-950 border-slate-800'
                          }`}
                        >

                          <div className="flex items-center justify-between">

                            <span className="font-bold text-white flex items-center gap-1">

                              <span className="text-amber-400">
                                {
                                  inc.type
                                }:
                              </span>

                              {
                                inc.title
                              }

                            </span>

                            <span
                              className={`text-[9px] px-1.5 py-0.5 rounded font-bold uppercase border ${
                                isResolved
                                  ? 'bg-emerald-500/20 text-emerald-400 border-emerald-500/40'
                                  : 'bg-amber-500/20 text-amber-400 border-amber-500/40'
                              }`}
                            >
                              {
                                inc.status
                              }
                            </span>

                          </div>

                          <p className="text-slate-300 text-[11px]">
                            {
                              inc.description
                            }
                          </p>

                          <div className="flex items-center justify-between text-[9px] text-slate-400 pt-1 border-t border-slate-800/60">

                            <span className="font-mono text-blue-400">

                              {
                                inc.roadName
                              } (
                              {inc.location?.lat?.toFixed(
                                4
                              )}
                              ,{' '}
                              {inc.location?.lng?.toFixed(
                                4
                              )}
                              )

                            </span>

                            <span className="font-bold uppercase text-amber-400">
                              {
                                inc.severity
                              }
                            </span>

                          </div>

                        </div>
                      );
                    })}

                </div>
              )}

            </div>

          </div>

          <div className="text-[10px] text-slate-500 pt-2 border-t border-slate-800">
            Connected to OpenStreetMap + OSRM routing
          </div>

        </div>

        {/* Map */}

        <div className="md:col-span-8 lg:col-span-9 h-full min-h-0">

          <IndoreMap
            key={`active-route-${selectedRouteIndex}-${routeSwitched ? 'switched' : 'primary'}`}
            provider="OpenStreetMap"
            roads={liveRoads}
            incidents={
              liveIncidents
            }
            constructions={[]}
            directionsRoute={(() => {
              /*
               * SINGLE SOURCE OF TRUTH FOR THE MAP:
               * pass every real OSRM candidate route plus the currently
               * selected index. IndoreMap then decides which candidate is
               * active (green) and which are alternatives (yellow).
               */
              const rawRoutes = Array.isArray(directionsData?.routes)
                ? directionsData.routes
                : [];

              if (rawRoutes.length === 0) {
                return null;
              }

              const routes = rawRoutes.map((route: any, index: number) => ({
                ...route,
                pathPoints: extractRoutePoints(directionsData, index),
                routeIndex: index
              }));

              const activeIndex =
                selectedRouteIndex >= 0 && selectedRouteIndex < routes.length
                  ? selectedRouteIndex
                  : 0;

              return {
                routes,
                routeIndex: activeIndex,
                pathPoints: routes[activeIndex]?.pathPoints || []
              };
            })()}
            selectedRoad={null}
            onSelectRoad={() => {}}
          />

        </div>

      </div>

      {/* ============================================================
          REAL-TIME DYNAMIC REROUTE ALERT MODAL
      ============================================================ */}

      {showRerouteModal && (
        <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">

          <div className="bg-slate-900 border border-red-500/50 rounded-2xl max-w-md w-full p-6 space-y-4 shadow-2xl relative animate-bounce-short">

            <div className="flex items-center space-x-3 text-red-400 border-b border-slate-800 pb-3">

              <div className="w-10 h-10 rounded-full bg-red-600/20 border border-red-500/40 flex items-center justify-center">

                <ShieldAlert className="w-6 h-6 animate-pulse" />

              </div>

              <div>

                <h3 className="font-extrabold text-base text-white">
                  🚨 {alertTitle}
                </h3>

                <p className="text-xs text-red-400">
                  LIVE AUTHORITY ALERT
                </p>

              </div>

            </div>

            {alertRoadName && (
              <div className="bg-red-950/50 border border-red-500/30 rounded-xl p-3">

                <span className="text-[10px] text-red-400 uppercase font-bold tracking-wider">
                  AFFECTED ROAD
                </span>

                <p className="text-white text-base font-extrabold mt-1">
                  {
                    alertRoadName
                  }
                </p>

              </div>
            )}

            <p className="text-xs text-slate-300 leading-relaxed">
              {
                alertMessage
              }
            </p>

            {alertReason && (
              <div className="bg-slate-950 p-3 rounded-xl border border-slate-800">

                <span className="text-[10px] text-slate-500 uppercase font-bold tracking-wider">
                  REASON / AUTHORITY MESSAGE
                </span>

                <p className="text-xs text-slate-300 mt-1 leading-relaxed">
                  {
                    alertReason
                  }
                </p>

              </div>
            )}

            <div className="bg-slate-950 p-3 rounded-xl border border-slate-800 space-y-2 text-xs">

              <div className="flex justify-between">

                <span className="text-slate-400">
                  Current Route:
                </span>

                <span className="font-bold text-red-400">
                  Affected
                </span>

              </div>

              <div className="flex justify-between">

                <span className="text-slate-400">
                  Auto Reroute:
                </span>

                <span
                  className={`font-bold ${
                    autoRerouteEnabled
                      ? 'text-emerald-400'
                      : 'text-amber-400'
                  }`}
                >
                  {autoRerouteEnabled
                    ? 'ENABLED'
                    : 'MANUAL'}
                </span>

              </div>

              <div className="flex justify-between">

                <span className="text-slate-400">
                  Alternate Route:
                </span>

                <span
                  className={`font-extrabold ${
                    directionsData?.routes?.length > 1
                      ? 'text-emerald-400'
                      : 'text-amber-400'
                  }`}
                >
                  {directionsData?.routes?.length > 1
                    ? 'Available'
                    : 'Not available'}
                </span>

              </div>

            </div>

            <div className="flex space-x-2 pt-2">

              <button
                onClick={async () => {
                  const affectedRoad =
                    alertRoadName
                      ? liveRoadsRef.current.find(
                          (road) =>
                            road.name ===
                            alertRoadName
                        )
                      : undefined;

                  /*
                   * Prefer the already-calculated OSRM alternatives that
                   * are visible to the user. Re-fetching here could return
                   * a different alternative set (or only one route), which
                   * made the popup button appear to do nothing.
                   */
                  const routes =
                    Array.isArray(
                      directionsData?.routes
                    )
                      ? directionsData.routes
                      : [];

                  const currentIndex =
                    selectedRouteIndexRef.current;

                  const candidates: Array<{
                    route: any;
                    index: number;
                  }> =
                    routes
                      .map(
                        (route: any, index: number) => ({
                          route,
                          index
                        })
                      )
                      .filter(
                        ({ index }: { route: any; index: number }) =>
                          index !== currentIndex
                      );

                  /*
                   * IMPORTANT: the popup must activate an alternative that
                   * is already visible in the OSRM response. The previous
                   * implementation filtered these candidates again with
                   * roadAffectsActiveRoute(). That check is intentionally
                   * NOT used here because the popup itself was generated
                   * after the route-impact check and this second geometry
                   * pass could incorrectly reject a valid OSRM alternative.
                   *
                   * The selected route is a real OSRM route, so activate it
                   * immediately. A fresh route calculation is only used when
                   * there is genuinely no second route in the current data.
                   */
                  const alternativeCandidates =
                    candidates;

                  if (alternativeCandidates.length > 0) {
                    alternativeCandidates.sort(
                      (a: { route: any; index: number }, b: { route: any; index: number }) =>
                        Number(
                          a.route?.duration ??
                            Infinity
                        ) -
                        Number(
                          b.route?.duration ??
                            Infinity
                        )
                    );

                    const selected =
                      alternativeCandidates[0];

                    const selectedPathPoints =
                      extractRoutePoints(
                        directionsData,
                        selected.index
                      );

                    const renderableSelectedRoute = {
                      ...selected.route,
                      pathPoints:
                        selectedPathPoints,
                      routeIndex:
                        selected.index
                    };

                    const nextDirectionsData = {
                      ...directionsData,
                      routes:
                        directionsData.routes.map(
                          (r: any, i: number) =>
                            i === selected.index
                              ? renderableSelectedRoute
                              : r
                        )
                    };

                    selectedRouteIndexRef.current =
                      selected.index;

                    setDirectionsData(
                      nextDirectionsData
                    );

                    setSelectedRouteIndex(
                      selected.index
                    );

                    setActiveRoute(
                      renderableSelectedRoute
                    );

                    setRouteSwitched(
                      selected.index !== 0
                    );

                    setShowRerouteModal(
                      false
                    );

                    setToastBanner(
                      affectedRoad
                        ? `Alternate OSRM route activated. Avoid ${affectedRoad.name}.`
                        : 'Alternate OSRM route activated.'
                    );

                    console.log(
                      'GatiRaksha: Popup alternate route activated',
                      {
                        routeIndex: selected.index,
                        route: selected.route,
                        pathPoints:
                          selected.route?.pathPoints?.length || 0
                      }
                    );

                    return;
                  }

                  /*
                   * Only fall back to a fresh OSRM calculation if the
                   * existing response has no usable alternative.
                   */
                  const rerouted =
                    await activateBestAlternativeRoute(
                      affectedRoad
                    );

                  setShowRerouteModal(
                    false
                  );

                  setToastBanner(
                    rerouted
                      ? affectedRoad
                        ? `Alternate OSRM route activated. Avoid ${affectedRoad.name}.`
                        : 'Alternate OSRM route activated.'
                      : 'No safe OSRM alternative route is currently available.'
                  );
                }}
                className="flex-1 bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 text-white font-extrabold text-xs py-3 rounded-xl shadow-lg uppercase"
              >
                SWITCH TO ALTERNATE ROUTE
              </button>

              <button
                onClick={() =>
                  setShowRerouteModal(
                    false
                  )
                }
                className="px-4 py-3 bg-slate-800 hover:bg-slate-700 text-slate-300 font-bold text-xs rounded-xl"
              >
                Dismiss
              </button>

            </div>

          </div>

        </div>
      )}

      {/* Civilian Incident Report Modal */}

      {showReportModal && (
        <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">

          <div className="bg-slate-900 border border-slate-700 rounded-2xl max-w-md w-full p-6 space-y-4 shadow-2xl">

            <div className="flex items-center justify-between border-b border-slate-800 pb-3">

              <h3 className="font-extrabold text-sm text-white">
                Report Road Hazard to Authorities
              </h3>

              <button
                onClick={() =>
                  setShowReportModal(
                    false
                  )
                }
                className="text-slate-400 hover:text-white text-xs"
              >
                ✕
              </button>

            </div>

            {reportSubmittedSuccess ? (
              <div className="py-6 text-center space-y-2">

                <CheckCircle2 className="w-10 h-10 text-emerald-400 mx-auto animate-bounce" />

                <h4 className="font-bold text-sm text-white">
                  Report Submitted to Verification Queue!
                </h4>

                <p className="text-xs text-slate-400">
                  Traffic police officers will inspect and update the live network.
                </p>

              </div>
            ) : (
              <form
                onSubmit={
                  handleReportSubmit
                }
                className="space-y-3 text-xs"
              >

                <div>

                  <label className="block text-slate-300 font-semibold mb-1">
                    Hazard Category
                  </label>

                  <select
                    value={
                      reportType
                    }
                    onChange={(e) =>
                      setReportType(
                        e.target
                          .value
                      )
                    }
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg p-2.5 text-white focus:outline-none"
                  >

                    <option value="ACCIDENT">
                      Accident / Collision
                    </option>

                    <option value="TRAFFIC_JAM">
                      Severe Unannounced Jam
                    </option>

                    <option value="ROAD_BLOCKAGE">
                      Debris / Road Blockage
                    </option>

                    <option value="WATERLOGGING">
                      Waterlogging / Flooding
                    </option>

                    <option value="VEHICLE_BREAKDOWN">
                      Stalled Vehicle
                    </option>

                    <option value="OTHER">
                      Other Hazard
                    </option>

                  </select>

                </div>

                <div>

                  <label className="block text-slate-300 font-semibold mb-1">
                    Description / Location Details
                  </label>

                  <textarea
                    rows={3}
                    value={
                      reportDesc
                    }
                    onChange={(e) =>
                      setReportDesc(
                        e.target
                          .value
                      )
                    }
                    placeholder="Describe obstacle, affected lanes, or landmarks..."
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg p-2.5 text-white focus:outline-none"
                    required
                  />

                </div>

                <div className="pt-2 flex justify-end space-x-2">

                  <button
                    type="button"
                    onClick={() =>
                      setShowReportModal(
                        false
                      )
                    }
                    className="px-4 py-2 bg-slate-800 text-slate-300 rounded-lg font-bold"
                  >
                    Cancel
                  </button>

                  <button
                    type="submit"
                    className="px-5 py-2 bg-blue-600 hover:bg-blue-500 text-white rounded-lg font-bold flex items-center space-x-1.5"
                  >

                    <Send className="w-3.5 h-3.5" />

                    <span>
                      Submit Report
                    </span>

                  </button>

                </div>

              </form>
            )}

          </div>

        </div>
      )}

    </div>
  );
};