/**
 * Settings › Animations (#18): which module each slot plays, and this device's low-power switch.
 * Loaded when the settings panel opens, so none of it is in the shelf page's bundle.
 */
import { useState } from "react";
import { refreshPrefs, setPref, usePrefs } from "../lib/prefs";
import { Toggle } from "../components/ui";
import { modulesFor, pick, SLOT_NAMES } from "./registry";
import { LOW_POWER, lowPower, reducedMotion } from "./runtime";
import { SLOT_PREF, SLOTS } from "./slots";
import "./animations.css";

export function setLowPower(on: boolean) {
  try {
    if (on) localStorage.setItem(LOW_POWER, "1");
    else localStorage.removeItem(LOW_POWER);
  } catch {
    // private mode: nothing to remember it in
  }
  refreshPrefs();
}

export default function AnimationSettings({ onLeave }: { onLeave?: () => void }) {
  const prefs = usePrefs();
  const [low, setLow] = useState(lowPower);
  const free = { labs: prefs.labs, reducedMotion: false, lowPower: false };
  return (
    <div className="settings__anim">
      <p className="settings__label">Animations</p>
      {SLOTS.map((slot) => (
        <label key={slot} className="anim-select">
          <span>{SLOT_NAMES[slot]}</span>
          <select className="field__input" value={pick(slot, prefs[SLOT_PREF[slot]], free).id} onChange={(e) => setPref(SLOT_PREF[slot], e.target.value)}>
            {modulesFor(slot, prefs.labs).map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
                {m.experimental ? " (experimental)" : ""}
              </option>
            ))}
          </select>
        </label>
      ))}
      <Toggle
        label="Low power"
        hint="No animations on this device."
        checked={low}
        onChange={(on) => {
          setLowPower(on);
          setLow(on);
        }}
      />
      {reducedMotion() && <p className="settings__warn">This device asks for reduced motion, so animations stay off.</p>}
      <a className="settings__styleguide" href="#playground" onClick={onLeave}>
        Animation playground
      </a>
    </div>
  );
}
