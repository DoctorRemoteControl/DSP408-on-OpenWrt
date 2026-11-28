import { t } from "./i18n.js";

// Keep a sampled event visible briefly after the next reading clears it.
export function createMeterIndicators(group, holdMs = 0, onClip) {
  const clip = group.querySelector(".clip");
  const limiter = group.querySelector(".limiter");
  function updateGroup() {
    group.hidden = clip.hidden && limiter.hidden;
  }

  function indicator(node, onSample) {
    let lastActive = -Infinity;
    let timer;
    return (value, label, heldLabel) => {
      clearTimeout(timer);
      const now = performance.now();
      if (value === true) lastActive = now;
      if (typeof value !== "boolean") lastActive = -Infinity;
      const remaining = lastActive + holdMs - now;
      const held = value === false && remaining > 0;
      node.hidden = value !== true && !held;
      node.dataset.active = String(value === true);
      node.textContent = held ? heldLabel : label;
      onSample?.(typeof value === "boolean" ? !node.hidden : null);
      if (held) {
        timer = setTimeout(() => {
          node.hidden = true;
          onSample?.(false);
          updateGroup();
        }, remaining);
      }
    };
  }

  const showClip = indicator(clip, onClip);
  const showLimiter = indicator(limiter);
  const clipHold = t("Clip hold");
  const limiterHold = t("Limiter hold");
  const limitHold = t("LIMIT hold");
  return (sample) => {
    showClip(sample?.clip, "Clip", clipHold);
    const dynamics = sample?.output_dynamics;
    if (dynamics) {
      showLimiter(dynamics.overview_indicator, "LIMIT", limitHold);
    } else {
      showLimiter(sample?.limiter_active, "Limiter", limiterHold);
    }
    updateGroup();
  };
}
