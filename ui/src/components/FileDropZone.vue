<script setup lang="ts">
import { shallowRef } from "vue";

// Drag-and-drop picker for the Feeding "Upload file" form: a dashed drop
// target rendered next to the "Choose file" button. Form-agnostic on purpose
// (pick = open the native file dialog, files = files dropped here) — the
// multi-file semantics live in SourceEditView.vue.
interface Props {
  disabled?: boolean;
}

const props = defineProps<Props>();

const emit = defineEmits<{ pick: []; files: [files: File[]] }>();

/** Visual "drop here" state — a plain flag, so shallowRef. */
const dragActive = shallowRef(false);

/** dragenter/dragleave fire for every child the pointer crosses; a depth
 * counter keeps the highlight stable while dragging over the inner text. */
let dragDepth = 0;

function onDragEnter(): void {
  if (props.disabled) return;
  dragDepth++;
  dragActive.value = true;
}

function onDragLeave(): void {
  if (props.disabled) return;
  dragDepth--;
  if (dragDepth <= 0) {
    dragDepth = 0;
    dragActive.value = false;
  }
}

function onDrop(event: DragEvent): void {
  dragDepth = 0;
  dragActive.value = false;
  if (props.disabled) return;
  const files = Array.from(event.dataTransfer?.files ?? []);
  if (files.length > 0) emit("files", files);
}
</script>

<template>
  <div
    class="drop-zone"
    :class="{ 'drop-zone--active': dragActive, 'drop-zone--disabled': disabled }"
    role="button"
    tabindex="0"
    aria-label="Drag and drop files here, or press Enter to browse"
    @click="emit('pick')"
    @keydown.enter.prevent="emit('pick')"
    @keydown.space.prevent="emit('pick')"
    @dragenter.prevent="onDragEnter"
    @dragover.prevent
    @dragleave.prevent="onDragLeave"
    @drop.prevent="onDrop"
  >
    <span class="oi oi-upload drop-zone__icon" aria-hidden="true" />
    <span class="drop-zone__line">Drag &amp; drop files here</span>
    <span class="drop-zone__hint">or click to browse — multiple files welcome</span>
  </div>
</template>

<style scoped>
.drop-zone {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 2px;
  min-width: 240px;
  min-height: 72px;
  padding: 8px 20px;
  border: 1px dashed var(--p-content-border-color);
  border-radius: var(--p-content-border-radius);
  color: var(--p-text-muted-color);
  text-align: center;
  cursor: pointer;
  outline: none;
  transition: border-color 0.15s ease, background-color 0.15s ease;
}
.drop-zone:hover,
.drop-zone--active {
  border-color: var(--p-primary-color);
}
.drop-zone--active {
  background: var(--p-highlight-background);
}
.drop-zone:focus-visible {
  outline: 2px solid var(--p-primary-color);
  outline-offset: 2px;
  border-color: var(--p-primary-color);
}
.drop-zone--disabled {
  opacity: 0.6;
  pointer-events: none;
}
.drop-zone__icon {
  font-size: 1.4rem;
  line-height: 1;
}
.drop-zone--active .drop-zone__icon,
.drop-zone--active .drop-zone__line {
  color: var(--p-primary-color);
}
.drop-zone__line {
  font-size: 0.875rem;
  font-weight: 600;
}
.drop-zone__hint {
  font-size: 0.75rem;
}
</style>
