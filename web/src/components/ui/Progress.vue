<script setup lang="ts">
import type { HTMLAttributes } from 'vue';
import { computed } from 'vue';
import { cn } from '@/lib/utils';

const props = withDefaults(
  defineProps<{
    modelValue?: number;
    class?: HTMLAttributes['class'];
  }>(),
  {
    modelValue: 0,
  },
);

const percentage = computed(() => Math.max(0, Math.min(100, props.modelValue)));
</script>

<template>
  <div
    data-slot="progress"
    role="progressbar"
    :aria-valuenow="Math.round(percentage)"
    aria-valuemin="0"
    aria-valuemax="100"
    :class="cn('relative h-1.5 w-full overflow-hidden rounded-full bg-primary/20', props.class)"
  >
    <div
      data-slot="progress-indicator"
      class="h-full rounded-full bg-primary transition-all duration-300 ease-out"
      :style="{ width: `${percentage}%` }"
    ></div>
  </div>
</template>
