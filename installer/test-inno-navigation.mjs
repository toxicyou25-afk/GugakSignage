import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = readFileSync(new URL("./GugakSignage.iss", import.meta.url), "utf8");
const nextButton = source.match(/function NextButtonClick\([\s\S]*?\nend;/i)?.[0];
const roleGetter = source.match(/function GetRoleArg\([\s\S]*?\nend;/i)?.[0];

test("Inno wizard keeps its UTF-8 BOM and defaults to one role-neutral combined program", () => {
  const bytes = readFileSync(new URL("./GugakSignage.iss", import.meta.url));
  assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  assert.doesNotMatch(source, /RolePage|관리자 전용|재생기 전용/);
  assert.ok(roleGetter, "the install script role getter remains available");
  assert.match(roleGetter, /Result\s*:=\s*'all'/i);
  assert.match(source, /단독 실행/);
  assert.match(source, /단독 실행[^\r\n]*인증서/);
});

test("LAN may be configured for the combined Manager and Player and keeps TLS validation", () => {
  assert.ok(nextButton, "the Inno wizard must validate the selected network mode");
  assert.match(source, /ModePage\.Add\('내부망 연결 \(HTTPS 인증서 필요\)'\)/);
  assert.match(source, /function ShouldSkipPage[\s\S]*?if \(PageID = TlsPage\.ID\) and \(GetModeArg\(''\) <> 'lan'\)/i);
  assert.match(nextButton, /CurPageID = TlsPage\.ID[\s\S]*?FileExists\(TlsPage\.Values\[0\]\)[\s\S]*?IsHttpsBaseUrl/);
  assert.doesNotMatch(nextButton, /RolePage|Combined[^\r\n]*LAN[^\r\n]*not supported|only supports standalone/i);
});

test("remote Player Manager URL and CA remain optional setup data, not install-time role selection", () => {
  assert.match(source, /Connect Player to a Manager/);
  assert.match(source, /Manager HTTPS URL/);
  assert.match(source, /CA certificate/);
  assert.match(source, /do not select an install role/);
  assert.doesNotMatch(source, /RolePage/);
});

test("saved network preference survives upgrades and only an operator edit forces -Mode", () => {
  // The wizard records the saved/pre-selected index, tracks an explicit /MODE override
  // and operator clicks, and only forwards -Mode when the selection actually changed.
  assert.match(source, /ModeInitialIndex\s*:=\s*ModePage\.SelectedValueIndex;/);
  assert.match(source, /ModeSelectionChanged\s*:=\s*ExpandConstant\('\{param:MODE\|\}'\)\s*<>\s*'';/);
  // TInputOptionWizardPage exposes no OnClick event; the option buttons are the
  // page's checklist box, so the operator change is captured through OnClickCheck.
  assert.match(source, /ModePage\.CheckListBox\.OnClickCheck\s*:=\s*@ModePageClick;/);
  assert.match(source, /ModeSelectionChanged\s*:=\s*ModePage\.SelectedValueIndex\s*<>\s*ModeInitialIndex;/);
  assert.match(
    source,
    /Parameters := Parameters \+ ' -Role "' \+ GetRoleArg\(''\) \+ '"';\s*\r?\n\s*if ModeSelectionChanged then\s*\r?\n\s*Parameters := Parameters \+ ' -Mode "' \+ GetModeArg\(''\) \+ '"';/i
  );
});
