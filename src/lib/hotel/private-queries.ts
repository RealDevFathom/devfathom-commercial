// Search terms may be guest names, addresses or telephone numbers. Keep them
// out of URLs, reverse proxy access logs and the automatic procedure audit.
export const hotelGuestSearches: ReadonlySet<string> = new Set([
  'hotelReservations.guests',
  'hotelReservations.search',
  'hotelReservations.list',
  'hotelFrontDesk.board',
  'hotelJourneys.stays',
]);
