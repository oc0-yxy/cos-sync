<script setup lang="ts">
import { computed } from 'vue';
import {
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogOverlay,
  AlertDialogPortal,
  AlertDialogRoot,
  AlertDialogTitle,
} from 'reka-ui';
import Button from '@/components/ui/Button.vue';

const props = withDefaults(
  defineProps<{
    open: boolean;
    title: string;
    description: string;
    confirmText?: string;
    cancelText?: string;
  }>(),
  {
    confirmText: '继续',
    cancelText: '取消',
  },
);

const emits = defineEmits<{
  'update:open': [value: boolean];
  confirm: [];
}>();

const openModel = computed({
  get: () => props.open,
  set: (value: boolean) => emits('update:open', value),
});
</script>

<template>
  <AlertDialogRoot v-model:open="openModel">
    <AlertDialogPortal>
      <AlertDialogOverlay class="dialog-overlay fixed inset-0 z-50 bg-black/50" />
      <AlertDialogContent
        class="dialog-content fixed left-1/2 top-1/2 z-50 grid w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 gap-4 rounded-lg border bg-background p-6 shadow-lg"
      >
        <div class="flex flex-col gap-2">
          <AlertDialogTitle class="text-base font-semibold leading-none tracking-tight">
            {{ title }}
          </AlertDialogTitle>
          <AlertDialogDescription class="text-sm leading-relaxed text-muted-foreground">
            {{ description }}
          </AlertDialogDescription>
        </div>
        <div class="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <AlertDialogCancel as-child>
            <Button variant="outline" size="sm">{{ cancelText }}</Button>
          </AlertDialogCancel>
          <AlertDialogAction as-child>
            <Button variant="destructive" size="sm" @click="emits('confirm')">
              {{ confirmText }}
            </Button>
          </AlertDialogAction>
        </div>
      </AlertDialogContent>
    </AlertDialogPortal>
  </AlertDialogRoot>
</template>
