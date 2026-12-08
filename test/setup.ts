// Every test starts without remembered bookings: the duplicate guard (src/shipmondo/freight.ts) is process-wide.
import { beforeEach } from 'vitest';
import { forgetBookings } from '../src/shipmondo/freight.js';

beforeEach(() => {
  forgetBookings();
});
