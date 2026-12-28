import { assert, it } from "@effect/vitest";

import {
  AUTO_APPLY_SCHEDULE,
  parseStoredSchedule,
  parseStoredSettings,
  toStoredSchedule,
} from "./schedule.ts";

it("parses stored schedules and reads auto-apply independently of the schedule", () => {
  assert.deepEqual(parseStoredSchedule("daily"), { schedule: "daily", autoApply: false });
  assert.deepEqual(parseStoredSchedule(AUTO_APPLY_SCHEDULE), {
    schedule: "daily",
    autoApply: true,
  });
  assert.deepEqual(parseStoredSchedule("off"), { schedule: "off", autoApply: false });
  assert.deepEqual(parseStoredSchedule(null), { schedule: "off", autoApply: false });
  assert.deepEqual(parseStoredSchedule(undefined), { schedule: "off", autoApply: false });
  assert.deepEqual(parseStoredSchedule("unknown"), { schedule: "off", autoApply: false });
  assert.equal(toStoredSchedule("daily"), "daily");
  assert.equal(toStoredSchedule("off"), "off");
  assert.deepEqual(parseStoredSettings("off", 1), { schedule: "off", autoApply: true });
  assert.deepEqual(parseStoredSettings("daily", 0), { schedule: "daily", autoApply: false });
  assert.deepEqual(parseStoredSettings("daily", 1), { schedule: "daily", autoApply: true });
  assert.deepEqual(parseStoredSettings(AUTO_APPLY_SCHEDULE, 0), {
    schedule: "daily",
    autoApply: true,
  });
});
