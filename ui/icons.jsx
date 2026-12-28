import React from 'react'

const strokes = {
  phone: 'M7 2.5h10a2 2 0 0 1 2 2v15a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-15a2 2 0 0 1 2-2ZM10.5 5h3M11 19h2m-4.5-7.5 2.5 2.4 4.7-5',
  wifi: 'M2 8a16.2 16.2 0 0 1 20 0M5.5 11.7a10.3 10.3 0 0 1 13 0M9 15.2a5 5 0 0 1 6 0M12 19h.01',
  usb: 'M12 22V3m-3 3 3-4 3 4M12 17l-6-4V9m6 5 6-4V7M5 8h2v2H5zm12-2h2v2h-2z',
  plus: 'M12 5v14m-7-7h14', close: 'm6 6 12 12M6 18 18 6',
  scan: 'M20.5 11a8.5 8.5 0 1 0-2 6.5M20.5 5v6h-6',
  check: 'm4 12 5 5L20 6', pause: 'M8 5v14M16 5v14',
  stop: 'M5 5h14v14H5z', lock: 'M5 10h14v11H5zM8 10V7a4 4 0 1 1 8 0v3M12 14v3',
  shield: 'M12 2 4 5v6c0 5.4 3.4 8.6 8 11 4.6-2.4 8-5.6 8-11V5Zm-3.5 9.8 2.4 2.4 4.7-5',
  arrow: 'M4 12h16m-6-6 6 6-6 6',
  display: 'M3 4.5h18v11.5H3zM9.5 20h5M12 16v4',
  back: 'M20 12H5m6-6-6 6 6 6',
  home: 'M4 11 12 4l8 7v9H4z',
  recent: 'M4 4.5h16v15H4zM9 4.5v15',
}
export function Icon({ name = 'phone', size = 16 }) {
  return <svg aria-hidden="true" viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round"><path d={strokes[name]} /></svg>
}
