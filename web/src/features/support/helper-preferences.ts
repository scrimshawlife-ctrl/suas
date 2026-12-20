import type { Schemas, ServiceCategory } from '../../api/types';

export type HelperSlot = Schemas['HelperSlot'];
export type HelperPreferences = Schemas['HelperPreferences'];
export type HelperPreferencesBody = Schemas['HelperPreferencesRequest'];

/** ServiceCategory order, which is also the order the server answers in. */
export const HELPER_CATEGORIES: readonly ServiceCategory[] = [
  'FOOD',
  'TRANSPORTATION',
  'SHELTER',
  'PEER_SUPPORT',
];

/** One row per day type, one checkbox per part of the day (R22.7, plan Decision 2). */
export const SLOT_ROWS: readonly {
  heading: string;
  slots: readonly { slot: HelperSlot; part: string; name: string }[];
}[] = [
  {
    heading: 'Weekdays',
    slots: [
      { slot: 'WEEKDAY_MORNING', part: 'Morning', name: 'Weekday mornings' },
      { slot: 'WEEKDAY_AFTERNOON', part: 'Afternoon', name: 'Weekday afternoons' },
      { slot: 'WEEKDAY_EVENING', part: 'Evening', name: 'Weekday evenings' },
    ],
  },
  {
    heading: 'Weekends',
    slots: [
      { slot: 'WEEKEND_MORNING', part: 'Morning', name: 'Weekend mornings' },
      { slot: 'WEEKEND_AFTERNOON', part: 'Afternoon', name: 'Weekend afternoons' },
      { slot: 'WEEKEND_EVENING', part: 'Evening', name: 'Weekend evenings' },
    ],
  },
];

const HELPER_SLOTS: readonly HelperSlot[] = SLOT_ROWS.flatMap((row) =>
  row.slots.map((entry) => entry.slot),
);

/** The PUT body: what is ticked, in the fixed category and slot order, whatever the tick order. */
export function preferencesBody(
  categories: ReadonlySet<ServiceCategory>,
  slots: ReadonlySet<HelperSlot>,
): HelperPreferencesBody {
  return {
    categories: HELPER_CATEGORIES.filter((category) => categories.has(category)),
    slots: HELPER_SLOTS.filter((slot) => slots.has(slot)),
  };
}
