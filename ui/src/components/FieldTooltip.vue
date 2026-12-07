<script setup lang="ts">
// FieldTooltip — the shared field-description affordance: a small
// question-mark button rendered beside the field name inside a
// .field-label-row (never nested in the <label> itself — labels must not own
// interactive controls). Clicking toggles the description inside a Popover
// anchored to the icon; the body renders pre-line, so a blank line in the
// text splits paragraphs. Click-first on purpose: hover tooltips never open
// on touch and cannot be closed on demand. Visible .field-hint helper
// paragraphs stay only for short must-read warnings — pure description copy
// moves into this tooltip. (Pattern: nunet FieldTooltip; gresy has no i18n.)
import Popover from "openvue/popover";
import { ref } from "vue";

defineOptions({ name: "FieldTooltip", inheritAttrs: false });

defineProps({
  text: { type: String, required: true },
});

const op = ref<InstanceType<typeof Popover> | null>(null);

function toggle(event: Event): void {
  op.value?.toggle(event);
}
</script>

<template>
  <button type="button" class="field-hint-trigger" title="Field help" aria-label="Field help" @click="toggle">
    <i class="oi oi-question-circle" aria-hidden="true" />
  </button>
  <Popover ref="op">
    <div class="field-hint-popover">{{ text }}</div>
  </Popover>
</template>
