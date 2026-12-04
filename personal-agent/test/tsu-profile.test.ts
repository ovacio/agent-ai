import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileGroupProfile } from "../src/integrations/tsu-profile.ts";
import { IntegrationGateway } from "../src/integrations/gateway.ts";
import { externalCalendarTools } from "../src/tools/external-calendar.ts";
import { setApprovalHandler } from "../src/security.ts";
import { intimeFixture, intimeConfig, otherGroup } from "./fixtures/tsu-intime.ts";
import { loadExternalCalendar } from "../src/integrations/external-calendar-config.ts";

const root = mkdtempSync(join(tmpdir(), "tsu-profile-"));
const fixture = intimeFixture();
const profile = new FileGroupProfile(root);
const gateway = new IntegrationGateway({ externalCalendar: fixture.connector(profile) });
const range = { dateFrom: "2026-12-01", dateTo: "2026-12-01" };
const get = (name: string) => externalCalendarTools(gateway).find((tool) => tool.name === "external_calendar__" + name)!;
try {
  assert.equal(profile.read(), undefined);
  assert.deepEqual(JSON.parse(await get("get_profile").run({})), { group: null });
  await assert.rejects(get("get_profile").run({ group: "972303" }));
  await assert.rejects(gateway.listExternalCalendarEvents(range), /группа ещё не сохранена/);
  assert.equal(fixture.state.calls.length, 0, "Без группы нет запроса с угаданным UUID");
  await gateway.listExternalCalendarEvents({ ...range, kind: "group", id: otherGroup });
  assert.equal(profile.read(), undefined, "Просмотр чужой группы не делает её личной");

  setApprovalHandler(async () => false);
  await assert.rejects(get("remember_group").run({ id: otherGroup }), /не подтверждено/);
  assert.equal(profile.read(), undefined);
  const before = fixture.state.calls.length;
  await assert.rejects(get("remember_group").run({ id: otherGroup, approved: true }));
  await assert.rejects(get("remember_group").run({ id: "../../etc" }));
  assert.equal(fixture.state.calls.length, before);
  await assert.rejects(get("remember_group").run({ id: "00000000-0000-0000-0000-000000000000" }), /не найдена/);
  assert.equal(profile.read(), undefined);

  const args = { id: otherGroup };
  let confirmations = 0;
  setApprovalHandler(async ({ action, details }) => {
    confirmations++;
    assert.match(action, /tsu.remember_group/);
    const snapshot = JSON.parse(details);
    assert.equal(snapshot.group.name, "972302");
    assert.equal(snapshot.group.id, otherGroup);
    args.id = intimeConfig.groupId; // Подмена исходного объекта не меняет точную операцию.
    return true;
  });
  assert.equal(JSON.parse(await get("remember_group").run(args)).remembered, true);
  assert.equal(confirmations, 1);
  assert.equal(profile.read()?.id, otherGroup);
  assert.equal((await gateway.listExternalCalendarEvents(range)).subject.name, "972302");
  assert.equal(statSync(join(root, ".local")).mode & 0o777, 0o700);
  assert.equal(statSync(join(root, ".local", "tsu-group.json")).mode & 0o777, 0o600);

  const reopened = new FileGroupProfile(root);
  const restarted = new IntegrationGateway({ externalCalendar: fixture.connector(reopened) });
  assert.equal((await restarted.listExternalCalendarEvents(range)).subject.id, otherGroup);
  writeFileSync(join(root, "external-calendar.json"), '{"provider":"tsu-intime"}');
  assert.equal(loadExternalCalendar(root)!.externalCalendarInfo.groupName, "972302", "Настоящий загрузчик восстанавливает профиль");
  setApprovalHandler(async () => false);
  await assert.rejects(restarted.rememberExternalGroup({ id: intimeConfig.groupId }), /не подтверждено/);
  assert.equal(reopened.read()?.id, otherGroup);
  setApprovalHandler(async () => true);
  await restarted.rememberExternalGroup({ id: intimeConfig.groupId });
  assert.equal(profile.read()?.name, "972303", "Изменение видит уже открытый профиль");
  await gateway.listExternalCalendarEvents({ ...range, kind: "group", id: otherGroup });
  assert.equal(profile.read()?.name, "972303");
  console.log("✓ Профиль ТГУ: неизвестная группа, отказ/подмена, точное подтверждение, сохранение, перезапуск, смена и независимость чужого расписания");

  const unsafe = mkdtempSync(join(tmpdir(), "tsu-profile-link-"));
  symlinkSync(join(root, ".local"), join(unsafe, ".local"));
  assert.throws(() => new FileGroupProfile(unsafe));
  chmodSync(join(root, ".local", "tsu-group.json"), 0o644);
  assert.throws(() => new FileGroupProfile(root));
  console.log("✓ Профиль ТГУ: права 700/600 и запрет символических ссылок");
} finally { setApprovalHandler(async () => false); await fixture.api.stop(true); }
