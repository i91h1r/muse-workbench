/// <reference types="vite/client" />
import type { MuseWorkbenchApi } from '../../shared/ipc';

declare global {
  interface Window {
    museApi: MuseWorkbenchApi;
  }
}

export {};
