/**
 * Notificaciones de Lacre: sobres que te piden firmar, firmas de otras personas,
 * documentos completados y recordatorios de vencimiento (fechas que extrae el análisis).
 * Se guardan en notifications.json.
 */
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

export type NotificationType = "envelope_received" | "envelope_signed" | "envelope_completed" | "reminder" | "delivery_failed";

export interface Notification {
  id: string;
  type: NotificationType;
  title: string;
  body: string;
  createdAt: string;
  read: boolean;
  link?: string; // ruta dentro de la app, p. ej. "#firmar=<token>"
  dueAt?: string; // solo recordatorios: fecha AAAA-MM-DD
  key?: string; // evita duplicar el mismo recordatorio
}

export class NotificationStore {
  private items: Notification[];

  constructor(
    private readonly path: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    try {
      this.items = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Notification[]) : [];
    } catch {
      this.items = [];
    }
  }

  add(n: Omit<Notification, "id" | "createdAt" | "read">): Notification | undefined {
    if (n.key && this.items.some((i) => i.key === n.key)) return undefined;
    const item: Notification = { ...n, id: randomUUID(), createdAt: this.now().toISOString(), read: false };
    this.items.unshift(item);
    this.items = this.items.slice(0, 500);
    this.save();
    return item;
  }

  /** Las más recientes primero; los recordatorios vencidos hace más de 30 días se ocultan. */
  list(): Notification[] {
    const cutoff = new Date(this.now().getTime() - 30 * 86_400_000).toISOString().slice(0, 10);
    return this.items.filter((i) => !i.dueAt || i.dueAt >= cutoff);
  }

  unread(): number {
    return this.list().filter((i) => !i.read).length;
  }

  markRead(ids?: string[]) {
    for (const i of this.items) if (!ids || ids.includes(i.id)) i.read = true;
    this.save();
  }

  remove(id: string) {
    this.items = this.items.filter((i) => i.id !== id);
    this.save();
  }

  private save() {
    writeFileSync(this.path, JSON.stringify(this.items, null, 2));
  }
}

const MONTHS = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];

/**
 * Convierte las fechas que devuelve el análisis a AAAA-MM-DD. Acepta ISO, 15/01/2027 y
 * «15 de enero de 2027». Devuelve undefined si no la reconoce o no es una fecha real.
 */
export function parseDocumentDate(s: string): string | undefined {
  const t = s.trim().toLowerCase();
  let y: number, m: number, d: number;
  let r: RegExpExecArray | null;
  if ((r = /^(\d{4})-(\d{2})-(\d{2})/.exec(t))) [y, m, d] = [Number(r[1]), Number(r[2]), Number(r[3])];
  else if ((r = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(t))) [d, m, y] = [Number(r[1]), Number(r[2]), Number(r[3])];
  else if ((r = /^(\d{1,2}) de ([a-zé]+) de (\d{4})$/.exec(t)) && MONTHS.includes(r[2]!.replace("setiembre", "septiembre"))) {
    [d, m, y] = [Number(r[1]), MONTHS.indexOf(r[2]!.replace("setiembre", "septiembre")) + 1, Number(r[3])];
  } else return undefined;
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return undefined; // 31/02…
  return date.toISOString().slice(0, 10);
}
