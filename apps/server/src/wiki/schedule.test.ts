import { assert, it } from "@effect/vitest";

import { AUTO_APPLY_SCHEDULE, parseStoredSchedule, toStoredSchedule } from "./schedule.ts";

it("parses stored schedules and formats the daily build-and-apply value", () => {
  assert.deepEqual(parseStoredSchedule("daily"), { schedule: "daily", autoApply: false });
  assert.deepEqual(parseStoredSchedule(AUTO_APPLY_SCHEDULE), {
    schedule: "daily",
    autoApply: true,
  });
  assert.deepEqual(parseStoredSchedule("off"), { schedule: "off", autoApply: false });
  assert.deepEqual(parseStoredSchedule(null), { schedule: "off", autoApply: false });
  assert.deepEqual(parseStoredSchedule(undefined), { schedule: "off", autoApply: false });
  assert.deepEqual(parseStoredSchedule("unknown"), { schedule: "off", autoApply: false });
  assert.equal(toStoredSchedule("daily", true), AUTO_APPLY_SCHEDULE);
  assert.equal(toStoredSchedule("daily", false), "daily");
  assert.equal(toStoredSchedule("off", true), "off");
  assert.equal(toStoredSchedule("off", false), "off");
});
