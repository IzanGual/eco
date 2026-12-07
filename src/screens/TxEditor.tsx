import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import {
  Add, ArrowRight, Camera, Checkmark, ChevronLeft, ChevronRight, Close, Edit, Repeat, Search, TrashCan, UserMultiple, Wallet as WalletIcon
  , Locked
} from '@carbon/icons-react';
import { db, newId, type Category, type DebtDir, type Frequency, type Transaction, type TxType } from '../db';
import { addDays, centsToInput, compressImage, dayLabel, andList, deleteTxAsking, findCategory, splitChangeWarning, FREQ_LABEL, dayOf, fmt, nextOccurrence, parseAmount, personBalances, processRecurring, takesMoneyOut, todayISO } from '../lib';
import { useData } from '../store';
import { useNav } from '../nav';
import { useHousehold } from '../useHousehold';
import { partnerName } from '../sync';
import { CatIcon, PALETTE } from '../icons';
import { GlassIconButton, Press, Segmented, Sheet, Tile, confirmDialog, spring, toast } from '../components/ui';

const LAST_WALLET = 'eco:lastWallet';

type Split = 'mine' | 'half' | 'equal' | 'part' | 'all';
const SPLITS: [Split, string][] = [['mine', 'Mío'], ['half', 'A medias'], ['equal', 'Entre varios'], ['part', 'Una parte'], ['all', 'Me lo deben todo']];

/** Split `cents` equally between me and `others` people. Leftover cents (e.g. 100 € / 3) go to my share. */
export function equalShares(cents: number, others: number) {
  const each = others > 0 ? Math.floor(cents / (others + 1)) : 0;
  return { each, mine: cents - each * others };
}

/** Cierra el teclado del móvil (quita el foco del campo en el que se escribe). */
const blurActive = () => (document.activeElement as HTMLElement | null)?.blur?.();

// ---------- Calculadora: "12,5+3−1" ----------
function evaluate(expr: string): number {
  const parts = expr.match(/[+−]?[^+−]+/g) ?? [];
  let total = 0;
  for (const p of parts) {
    const sign = p.startsWith('−') ? -1 : 1;
    const n = Number(p.replace(/^[+−]/, '').replace(',', '.'));
    if (Number.isFinite(n)) total += sign * Math.round(n * 100);
  }
  return total;
}

const TITLES: Record<TxType, string> = { expense: 'Nuevo gasto', income: 'Nuevo ingreso', transfer: 'Mover dinero', debt: 'Préstamo' };
const SAVE: Record<TxType, string> = { expense: 'Guardar gasto', income: 'Guardar ingreso', transfer: 'Guardar', debt: 'Guardar' };

export function TxEditor({ id, type: initialType, defaults, repeat: initialRepeat }: { id?: number; type?: TxType; defaults?: Partial<Transaction>; repeat?: Frequency }) {
  const { categories, wallets, catMap, walletMap, recurring, txs, people, personMap } = useData();
  const nav = useNav();
  const isNew = id == null;

  const lastWallet = Number(localStorage.getItem(LAST_WALLET)) || undefined;
  // Por defecto, una cartera de la que se puede gastar (las de ahorros solo reciben dinero)
  const firstWallet = wallets.find((w) => w.id === lastWallet && !w.savings)?.id ?? wallets.find((w) => !w.savings)?.id ?? wallets[0]?.id;

  const [loaded, setLoaded] = useState(isNew);
  const [type, setType] = useState<TxType>(initialType ?? defaults?.type ?? 'expense');
  const [expr, setExpr] = useState(defaults?.amount ? centsToInput(defaults.amount) : '');
  const [categoryId, setCategoryId] = useState<number | undefined>(defaults?.categoryId);
  const [walletId, setWalletId] = useState<number | undefined>(defaults?.walletId ?? firstWallet);
  const [toWalletId, setToWalletId] = useState<number | undefined>(wallets.find((w) => w.id !== firstWallet)?.id);
  const [date, setDate] = useState(defaults?.date ?? todayISO());
  const [note, setNote] = useState(defaults?.note ?? '');
  const [photo, setPhoto] = useState<Blob | undefined>();
  const [repeat, setRepeat] = useState<Frequency | ''>(initialRepeat ?? '');
  const [recurringId, setRecurringId] = useState<number | undefined>();
  const [personId, setPersonId] = useState<number | undefined>(defaults?.personId);
  const [dir, setDir] = useState<DebtDir>(defaults?.dir ?? 'out');
  // Si te devuelven más de lo que te debían (o pagas más de lo que debías): ¿la diferencia es tuya o sigue siendo préstamo?
  const [excessMode, setExcessMode] = useState<'keep' | 'debt' | null>(null);
  const origPersonId = useRef<number | undefined>(undefined);
  const origWalletId = useRef<number | undefined>(undefined);
  // ¿De quién es el gasto? Todo tuyo, a medias, una parte o todo de otra persona (entonces es un préstamo)
  const [split, setSplit] = useState<Split>('mine');
  const [priv, setPriv] = useState(false);
  const house = useHousehold();
  const [sharePerson, setSharePerson] = useState<number | undefined>();
  const [shareExpr, setShareExpr] = useState('');
  // «Entre varios»: everyone who owes me an equal part (I count too)
  const [group, setGroup] = useState<number[]>([]);
  const toggleGroup = (pid: number) => setGroup((g) => (g.includes(pid) ? g.filter((x) => x !== pid) : [...g, pid]));
  const [sheet, setSheet] = useState<null | 'category' | 'wallet' | 'to' | 'repeat' | 'person' | 'sharePerson'>(null);
  const [typing, setTyping] = useState(false);
  const [viewPhoto, setViewPhoto] = useState(false);
  const [shake, setShake] = useState(0);
  const noteTouched = useRef(false);
  const touchY = useRef(0);

  // Shared expense being edited: the movement actually edited (my part) and each person's part as saved
  const [txId, setTxId] = useState(id);
  const origParts = useRef<Transaction[]>([]);
  const origSplitId = useRef<number | undefined>(undefined);
  // A split saved with unequal parts by someone else: it can't be recalculated safely, so it is locked
  const [lockedTotal, setLockedTotal] = useState(0);

  useEffect(() => {
    if (isNew) return;
    (async () => {
      let t = await db.transactions.get(id);
      if (!t) return nav.pop();
      let parts: Transaction[] = [];
      if (t.splitId != null) {
        const group = await db.transactions.filter((x) => x.splitId === t!.splitId).toArray();
        const main = group.find((x) => x.type !== 'debt');
        // One person's part opens the whole shared expense: that's the only place where it can be changed well
        if (main && main.id !== t.id) {
          t = main;
          toast('Es parte de un gasto repartido: aquí cambias todo el reparto');
        }
        if (main) parts = group.filter((x) => x.id !== main.id && x.type === 'debt' && x.dir === 'out' && x.personId != null);
      }
      setTxId(t.id);
      origParts.current = parts;
      origSplitId.current = parts.length ? t.splitId : undefined;
      const total = t.amount + parts.reduce((s, p) => s + p.amount, 0);
      if (parts.length === 1) {
        setSharePerson(parts[0].personId);
        if (parts[0].amount === Math.floor(total / 2) || parts[0].amount === Math.round(total / 2)) setSplit('half');
        else { setSplit('part'); setShareExpr(centsToInput(parts[0].amount)); }
      } else if (parts.length > 1) {
        setGroup(parts.map((p) => p.personId!));
        setSplit('equal');
        const fair = equalShares(total, parts.length);
        if (!parts.every((p) => p.amount === fair.each) || t.amount !== fair.mine) setLockedTotal(total);
      }
      setType(t.type);
      setExpr(centsToInput(total));
      setCategoryId(t.categoryId);
      setWalletId(t.walletId);
      origWalletId.current = t.walletId;
      setToWalletId(t.toWalletId);
      setDate(t.date);
      setNote(t.note);
      setPhoto(t.photo);
      setRecurringId(t.recurringId);
      setPriv(!!t.private);
      setPersonId(t.personId);
      origPersonId.current = t.personId;
      setDir(t.dir ?? 'out');
      setLoaded(true);
    })();
  }, [id]); // eslint-disable-line react-hooks/exhaustive-deps

  const photoUrl = useMemo(() => (photo ? URL.createObjectURL(photo) : undefined), [photo]);
  useEffect(() => () => { if (photoUrl) URL.revokeObjectURL(photoUrl); }, [photoUrl]);

  const catType = type === 'income' ? 'income' : 'expense';
  const selected = categoryId != null ? catMap.get(categoryId) : undefined;
  const selectedParent = selected?.parentId != null ? catMap.get(selected.parentId) : undefined;
  const rec = recurringId != null ? recurring.find((r) => r.id === recurringId) : undefined;
  const subParent = selected ? (selectedParent ?? selected) : undefined;
  const subs = subParent ? categories.filter((c) => c.parentId === subParent.id) : [];

  useEffect(() => {
    if (selected && selected.type !== catType) setCategoryId(undefined);
  }, [catType]); // eslint-disable-line react-hooks/exhaustive-deps

  // Categorías más usadas en los últimos 90 días (incluye subcategorías)
  const frequent = useMemo(() => {
    const since = new Date(Date.now() - 90 * 864e5).toISOString().slice(0, 10);
    const count = new Map<number, number>();
    for (const t of txs) {
      if (t.date < since) break;
      if (t.type === catType && t.categoryId != null) count.set(t.categoryId, (count.get(t.categoryId) ?? 0) + 1);
    }
    const ids = [...count.entries()].sort((a, b) => b[1] - a[1]).map(([k]) => k);
    const fallback = categories.filter((c) => c.type === catType && c.parentId == null).map((c) => c.id!);
    return [...new Set([...ids, ...fallback])].slice(0, 7).map((k) => catMap.get(k)).filter(Boolean) as Category[];
  }, [txs, catType, categories, catMap]);

  // Notas anteriores → sugerencias (y su última categoría)
  const noteIndex = useMemo(() => {
    const m = new Map<string, { note: string; categoryId?: number; n: number }>();
    for (const t of txs) {
      if (!t.note || t.type !== type) continue;
      const k = t.note.toLowerCase();
      const e = m.get(k);
      if (e) e.n++;
      else m.set(k, { note: t.note, categoryId: t.categoryId, n: 1 });
    }
    return m;
  }, [txs, type]);
  const suggestions = useMemo(() => {
    const q = note.trim().toLowerCase();
    if (!q || !typing) return [];
    return [...noteIndex.values()].filter((e) => e.note.toLowerCase().startsWith(q) && e.note.toLowerCase() !== q).sort((a, b) => b.n - a.n).slice(0, 4);
  }, [note, noteIndex, typing]);

  // Si la nota coincide con una anterior y no hay categoría, la ponemos sola
  useEffect(() => {
    if (categoryId != null || type === 'transfer' || type === 'debt') return;
    const hit = noteIndex.get(note.trim().toLowerCase());
    if (hit?.categoryId != null) setCategoryId(hit.categoryId);
  }, [note]); // eslint-disable-line react-hooks/exhaustive-deps

  // Todas las categorías principales, ordenadas por lo que más usas (las subcategorías salen al elegir)
  const gridCats = useMemo(() => {
    const score = new Map<number, number>();
    frequent.forEach((c, i) => {
      const root = c.parentId ?? c.id!;
      score.set(root, Math.max(score.get(root) ?? 0, 100 - i));
    });
    return categories
      .filter((c) => c.type === catType && c.parentId == null)
      .sort((a, b) => (score.get(b.id!) ?? 0) - (score.get(a.id!) ?? 0) || a.order - b.order);
  }, [categories, catType, frequent]);
  // A la vista solo dos filas: las 7 más usadas (la elegida siempre) y «Más» para el resto
  const shownCats = useMemo(() => {
    const top = gridCats.slice(0, 7);
    const root = selectedParent ?? selected;
    if (root && root.parentId == null && !top.some((c) => c.id === root.id)) top[top.length - 1] = root;
    return top;
  }, [gridCats, selected, selectedParent]);

  // Ahorros: solo reciben dinero. Si este movimiento saca dinero, sus carteras no se ofrecen como origen
  // (salvo la que ya tenía un movimiento antiguo que estás editando)
  const outflow = takesMoneyOut(type, dir);
  const sourceWallets = useMemo(
    () => wallets.filter((w) => !(outflow && w.savings) || w.id === origWalletId.current),
    [wallets, outflow, loaded] // eslint-disable-line react-hooks/exhaustive-deps
  );
  useEffect(() => {
    if (!loaded || walletId == null || sourceWallets.some((w) => w.id === walletId)) return;
    const next = sourceWallets[0]?.id;
    setWalletId(next);
    if (toWalletId === next) setToWalletId(wallets.find((x) => x.id !== next)?.id);
  }, [sourceWallets]); // eslint-disable-line react-hooks/exhaustive-deps

  // Las 3 carteras que más usas (la elegida siempre visible)
  const quickWallets = useMemo(() => {
    const count = new Map<number, number>();
    for (const t of txs.slice(0, 400)) count.set(t.walletId, (count.get(t.walletId) ?? 0) + 1);
    const sorted = [...sourceWallets].sort((a, b) => (count.get(b.id!) ?? 0) - (count.get(a.id!) ?? 0) || a.order - b.order);
    const top = sorted.slice(0, 3);
    const cur = sourceWallets.find((w) => w.id === walletId);
    if (cur && !top.includes(cur)) top[top.length - 1] = cur;
    return top;
  }, [txs, sourceWallets, walletId]);

  const cents = evaluate(expr);
  const splitting = type === 'expense' && split !== 'mine';
  const equal = splitting && split === 'equal';
  const shares = equalShares(cents, equal ? group.length : 0);
  const locked = lockedTotal > 0;
  const share = locked ? origParts.current.reduce((s, p) => s + p.amount, 0)
    : !splitting ? 0 : equal ? shares.each * group.length : split === 'half' ? Math.floor(cents / 2) : split === 'all' ? cents : parseAmount(shareExpr);
  // Si te lo deben todo, no es un gasto tuyo: se guarda como préstamo a esa persona
  const allOwed = splitting && !locked && !equal && cents > 0 && share >= cents;
  // Who owes what once saved (each person's debt in a shared expense)
  const owers: { pid: number; amount: number }[] = locked ? origParts.current.map((p) => ({ pid: p.personId!, amount: p.amount }))
    : !splitting || allOwed ? [] : equal ? group.map((pid) => ({ pid, amount: shares.each }))
    : sharePerson != null ? [{ pid: sharePerson, amount: share }] : [];
  const amountRef = useRef<HTMLInputElement>(null);
  const noteRef = useRef<HTMLInputElement>(null);
  const noteBox = useRef<HTMLDivElement>(null);
  // La nota sube arriba en cuanto se enfoca (al tocarla o sola tras elegir categoría), no al empezar a escribir.
  // Se repite cuando el teclado acaba de abrirse, que es cuando cambia el hueco visible.
  const showNote = () => {
    const go = () => noteBox.current?.scrollIntoView({ block: 'start', behavior: 'smooth' });
    requestAnimationFrame(go);
    setTimeout(go, 350);
  };
  // Con la categoría definitiva elegida, lo siguiente es la nota: se enfoca (en el mismo toque, para que el
  // iPhone abra el teclado) y sube arriba. Si ya hay nota, solo se cierra el teclado.
  const pickCategory = (id: number) => {
    setCategoryId(id);
    if (note.trim()) return blurActive();
    noteRef.current?.focus({ preventScroll: true });
    showNote();
  };

  // Personas a las que sueles prestar o que te deben, para elegir de un toque
  const quickPeople = useMemo(() => {
    const ids: number[] = [];
    for (const t of txs) {
      if (t.personId != null && !ids.includes(t.personId)) ids.push(t.personId);
      if (ids.length >= 6) break;
    }
    const list = ids.map((i) => personMap.get(i)).filter((p) => p && !p.archived) as typeof people;
    for (const p of people) if (!p.archived && !list.includes(p) && list.length < 6) list.push(p);
    for (const pid of [...group].reverse().concat(sharePerson != null ? [sharePerson] : [])) {
      const cur = personMap.get(pid);
      if (cur && !list.includes(cur)) list.unshift(cur);
    }
    return list;
  }, [txs, people, personMap, sharePerson, group]);
  // El teclado del móvil ya viene abierto desde el botón + (ver focusKeyboard): pasamos el foco al importe
  useEffect(() => {
    if (isNew && !expr) amountRef.current?.focus({ preventScroll: true });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Préstamos: lo que había pendiente con esa persona antes de este movimiento (positivo = te debe)
  const owedBefore = type === 'debt' && personId != null && isNew ? personBalances(txs).get(personId) ?? 0 : 0;
  // Lo que pasa de saldar la deuda: te devuelve 60 cuando te debía 50 → 10 de más
  const excess = type !== 'debt' || !isNew || personId == null ? 0
    : dir === 'in' ? (owedBefore > 0 && cents > owedBefore ? cents - owedBefore : 0)
    : (owedBefore < 0 && cents > -owedBefore ? cents + owedBefore : 0);
  // Por defecto: lo que te devuelven de más es tuyo (ingreso); lo que pagas de más, un préstamo nuevo
  const keepExcess = excess > 0 && (excessMode ?? (dir === 'in' ? 'keep' : 'debt')) === 'keep';

  const missing =
    cents <= 0 ? 'Escribe el importe'
    : outflow && walletId != null && walletMap.get(walletId)?.savings && walletId !== origWalletId.current ? 'De los ahorros no se puede sacar'
    : type === 'transfer' ? (toWalletId == null || toWalletId === walletId ? 'Elige a qué cartera va' : '')
    : type === 'debt' ? (personId == null ? 'Elige con quién' : '')
    : locked && (cents !== lockedTotal || type !== 'expense') ? 'Este reparto no se puede cambiar'
    : splitting && !allOwed && repeat ? 'Un gasto repartido no se repite'
    : equal && group.length === 0 ? '¿Entre quiénes?'
    : equal && shares.each <= 0 ? 'Importe demasiado pequeño'
    : splitting && !equal && sharePerson == null ? '¿Quién te lo debe?'
    : splitting && share <= 0 ? 'Escribe cuánto te debe'
    : categoryId == null && !allOwed ? 'Elige una categoría'
    : '';
  const valid = !missing && walletId != null;

  // A quick double tap on «Guardar» must not save the movement twice
  const savingRef = useRef(false);
  async function save() {
    if (savingRef.current) return;
    if (!valid) {
      setShake((s) => s + 1);
      if (cents > 0 && splitting && (equal ? group.length === 0 : sharePerson == null)) setSheet('sharePerson');
      else if (cents > 0 && type !== 'transfer' && type !== 'debt' && categoryId == null && !allOwed) setSheet('category');
      if (cents > 0 && type === 'debt' && personId == null) setSheet('person');
      return;
    }
    savingRef.current = true;
    try {
      if (!(await persist())) savingRef.current = false; // cancelled: nothing saved
    } catch (e) {
      savingRef.current = false; // let the person try again
      throw e;
    }
  }

  async function persist() {
    const tx: Transaction = allOwed ? {
      // Todo lo debe otra persona: préstamo (no cuenta como gasto tuyo); la categoría queda en la nota
      type: 'debt',
      dir: 'out',
      personId: sharePerson,
      amount: cents,
      walletId: walletId!,
      date,
      note: note.trim() || selected?.name || '',
      photo,
      private: priv || undefined,
      createdAt: Date.now()
    } : {
      type,
      amount: splitting ? cents - share : cents,
      walletId: walletId!,
      toWalletId: type === 'transfer' ? toWalletId : undefined,
      categoryId: type === 'transfer' || type === 'debt' ? undefined : categoryId,
      personId: type === 'debt' ? personId : type === 'transfer' ? undefined : origPersonId.current,
      dir: type === 'debt' ? dir : undefined,
      date,
      note: note.trim(),
      photo,
      recurringId,
      private: priv || undefined,
      createdAt: Date.now()
    };
    localStorage.setItem(LAST_WALLET, String(walletId));
    // La diferencia que te quedas (o regalas) sale del préstamo y se apunta como ingreso (o gasto) aparte
    const extra: Transaction | null = keepExcess ? {
      type: dir === 'in' ? 'income' : 'expense',
      amount: excess,
      walletId: walletId!,
      categoryId: dir === 'in' ? await findCategory('income', ['Otros ingresos', 'Extra', 'Regalos']) : await findCategory('expense', ['Regalos', 'Otros']),
      personId,
      date,
      note: note.trim() || (dir === 'in' ? `De más de ${personMap.get(personId!)?.name ?? 'un préstamo'}` : `Regalo a ${personMap.get(personId!)?.name ?? 'alguien'}`),
      private: priv || undefined,
      createdAt: Date.now()
    } : null;
    if (extra) tx.amount = cents - excess;
    const partNote = `Su parte${note.trim() ? ` · ${note.trim()}` : selected ? ` · ${selected.name}` : ''}`;
    if (isNew) {
      if (repeat) {
        const { photo: _p, createdAt: _c, recurringId: _r, date: _d, ...tpl } = tx;
        tx.recurringId = await db.recurring.add({ ...tpl, frequency: repeat, day: dayOf(date), nextDate: nextOccurrence(date, repeat, dayOf(date)), active: true });
      }
      // A shared expense is my part (expense) + one debt per person, all linked by splitId (deleted together)
      const splitId = owers.length ? newId() : undefined;
      await db.transaction('rw', db.transactions, async () => {
        await db.transactions.add(splitId ? { ...tx, splitId } : tx);
        if (extra) await db.transactions.add(extra);
        for (const o of owers) {
          await db.transactions.add({
            type: 'debt', dir: 'out', personId: o.pid, amount: o.amount, walletId: walletId!, date,
            note: partNote, splitId, private: priv || undefined, createdAt: Date.now()
          });
        }
      });
      await processRecurring();
      toast(allOwed ? `${personMap.get(sharePerson!)?.name ?? 'Esa persona'} te debe ${fmt(cents)}`
        : equal ? `Tu parte: ${fmt(shares.mine)} · cada uno te debe ${fmt(shares.each)}`
        : extra ? (dir === 'in' ? `En paz, y ${fmt(excess)} de ingreso` : `En paz, y ${fmt(excess)} de gasto`)
        : type === 'expense' ? 'Gasto guardado' : type === 'income' ? 'Ingreso guardado' : type === 'debt' ? 'Préstamo guardado' : 'Transferencia guardada');
    } else {
      // Changing a shared expense: warn before someone stops owing their part, or ends up being owed by me
      const warn = splitChangeWarning(origParts.current, allOwed && sharePerson != null ? [{ pid: sharePerson, amount: cents }] : owers, personBalances(txs), (pid) => personMap.get(pid)?.name ?? '?');
      if (warn && !(await confirmDialog('¿Cambiar el reparto?', { message: warn, confirm: 'Cambiar', destructive: false }))) return false;
      if (repeat && recurringId == null) {
        const { photo: _p, createdAt: _c, recurringId: _r, date: _d, ...tpl } = tx;
        tx.recurringId = await db.recurring.add({ ...tpl, frequency: repeat, day: dayOf(date), nextDate: nextOccurrence(date, repeat, dayOf(date)), active: true });
      }
      const { createdAt: _c, ...changes } = tx;
      const splitId = owers.length ? origSplitId.current ?? newId() : undefined;
      await db.transaction('rw', db.transactions, async () => {
        // undefined removes the field (e.g. the category when it becomes a loan, or the link when it stops being shared)
        await db.transactions.update(txId!, { ...changes, photo, splitId, ...(allOwed ? { categoryId: undefined, recurringId: undefined } : {}) });
        const left = [...origParts.current];
        for (const o of owers) {
          const fields = { amount: o.amount, walletId: walletId!, date, note: partNote, splitId, private: priv || undefined };
          const i = left.findIndex((p) => p.personId === o.pid);
          if (i >= 0) {
            await db.transactions.update(left[i].id!, fields);
            left.splice(i, 1);
          } else {
            await db.transactions.add({ type: 'debt', dir: 'out', personId: o.pid, createdAt: Date.now(), ...fields });
          }
        }
        if (left.length) await db.transactions.bulkDelete(left.map((p) => p.id!));
      });
      await processRecurring();
      toast(owers.length > 1 && !locked ? `Reparto recalculado: tu parte ${fmt(tx.amount)} · cada uno ${fmt(owers[0].amount)}` : 'Cambios guardados');
    }
    nav.pop();
    return true;
  }

  async function remove() {
    const t = await db.transactions.get(txId!);
    if (!t || !(await deleteTxAsking(confirmDialog, t))) return;
    toast('Movimiento eliminado');
    nav.pop();
  }

  async function onPhoto(e: React.ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f) return;
    try { setPhoto(await compressImage(f)); } catch { setPhoto(f); }
  }

  if (!loaded) return null;

  const wallet = walletId != null ? walletMap.get(walletId) : undefined;
  const toWallet = toWalletId != null ? walletMap.get(toWalletId) : undefined;
  const person = personId != null ? personMap.get(personId) : undefined;
  const debtAfter = (() => {
    if (type !== 'debt' || personId == null) return null;
    const cur = personBalances(txs).get(personId) ?? 0;
    const editing = !isNew ? 0 : 1;
    const after = keepExcess ? 0 : cur + editing * (dir === 'out' ? cents : -cents);
    return { cur, after };
  })();

  return (
    <Sheet onClose={nav.pop} full>
      {/* Cabecera */}
      <div className="flex items-center gap-2 px-4 pb-3">
        <GlassIconButton onClick={nav.pop} label="Cerrar"><Close size={20} /></GlassIconButton>
        <span className="flex-1 text-center text-[17px] font-semibold">{isNew ? TITLES[type] : 'Editar'}</span>
        {!isNew && <GlassIconButton onClick={remove} label="Eliminar" className="text-accent"><TrashCan size={20} /></GlassIconButton>}
        <Press scale={0.92} onClick={save} className={`h-10 rounded-full px-4 text-[15px] font-semibold transition-colors ${valid ? 'bg-accent text-white' : 'bg-ink/[0.07] text-ink3'}`}>Guardar</Press>
      </div>
      <div className="px-4">
        <Segmented
          id="txtype"
          value={type}
          onChange={(t) => { setType(t); setSplit('mine'); }}
          options={[{ value: 'expense', label: 'Gasto' }, { value: 'income', label: 'Ingreso' }, { value: 'transfer', label: 'Mover' }, { value: 'debt', label: 'Préstamo' }]}
        />
      </div>

      <div
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-4"
        onFocus={(e) => (e.target as HTMLElement).tagName === 'INPUT' && (e.target as HTMLInputElement).type !== 'date' && (e.target as HTMLInputElement).type !== 'file' && setTyping(true)}
        onBlur={() => setTimeout(() => setTyping(false), 120)}
        // Al arrastrar para ver lo de abajo se cierra el teclado (como en las apps del iPhone)
        onTouchStart={(e) => { touchY.current = e.touches[0].clientY; }}
        onTouchMove={(e) => { if (typing && Math.abs(e.touches[0].clientY - touchY.current) > 12) blurActive(); }}
      >
        {/* Importe: teclado numérico del propio móvil */}
        <motion.label key={shake} animate={shake ? { x: [0, -10, 9, -6, 4, 0] } : {}} transition={{ duration: 0.4 }} className="flex items-baseline justify-center gap-1.5 pb-3 pt-2">
          <input
            ref={amountRef}
            value={expr}
            onChange={(e) => setExpr(e.target.value.replace(/[^\d.,]/g, '').replace('.', ','))}
            inputMode="decimal"
            enterKeyHint="next"
            placeholder="0"
            aria-label="Importe"
            onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
            style={{ width: `${Math.max(1, expr.length || 1) + 0.4}ch` }}
            className={`max-w-[80%] bg-transparent text-right font-serif text-[52px] leading-none tabular-nums caret-accent outline-none placeholder:text-ink3 ${type === 'income' ? 'text-pos' : ''}`}
          />
          <span className="font-serif text-[28px] text-ink3">€</span>
        </motion.label>

        {/* Categoría: todas las principales a la vista, las más usadas primero */}
        {(type === 'expense' || type === 'income') && (
          <>
            <div className="flex items-baseline justify-between px-1 pb-2">
              <span className="text-[15px] font-semibold">¿En qué?</span>
              <span className={`text-[13px] ${selected ? 'font-semibold text-ink' : 'text-ink3'}`}>{selected ? (selectedParent ? `${selectedParent.name} › ${selected.name}` : selected.name) : 'Toca una categoría'}</span>
            </div>
            <div className="grid grid-cols-4 gap-x-1.5 gap-y-2.5">
              {shownCats.map((c) => {
                const on = categoryId === c.id || selected?.parentId === c.id;
                return (
                  <Press key={c.id} scale={0.88} onClick={() => {
                      // Con subcategorías esperamos a que elija una; sin ellas, ya está: a la nota
                      if (categories.some((s) => s.parentId === c.id)) { setCategoryId(c.id); blurActive(); }
                      else pickCategory(c.id!);
                    }} className="flex min-w-0 flex-col items-center gap-1.5">
                    <Tile icon={c.icon} color={c.color} size={46} active={on} />
                    <span className={`w-full truncate text-center text-[12px] leading-tight ${on ? 'font-semibold text-ink' : 'text-ink2'}`}>{c.name}</span>
                  </Press>
                );
              })}
              <Press scale={0.88} onClick={() => { blurActive(); setSheet('category'); }} className="flex flex-col items-center gap-1.5">
                <span className="flex h-[46px] w-[46px] items-center justify-center rounded-[16px] bg-ink/[0.06] text-ink2"><Add size={20} /></span>
                <span className="text-[12px] text-ink2">Más</span>
              </Press>
            </div>
            {subParent && <SubcategoryBar key={subParent.id} parent={subParent} subs={subs} value={categoryId} onPick={pickCategory} />}
          </>
        )}

        {type === 'transfer' && (
          <div className="flex items-center gap-2">
            <WalletCard label="Desde" w={wallet} onClick={() => setSheet('wallet')} />
            <motion.span animate={{ x: [0, 4, 0] }} transition={{ repeat: Infinity, duration: 1.6 }} className="text-ink3"><ArrowRight size={22} /></motion.span>
            <WalletCard label="Hacia" w={toWallet} onClick={() => setSheet('to')} />
          </div>
        )}

        {type === 'debt' && (
          <>
            <Press scale={0.98} onClick={() => setSheet('person')} className={`flex w-full items-center gap-3 rounded-[22px] p-3 text-left ${person ? 'bg-surface' : 'border-[1.5px] border-dashed border-ink/20'}`}>
              <Avatar name={person?.name} color={person?.color} size={44} />
              <div className="flex-1">
                <p className="text-[12px] font-medium text-ink3">Con quién</p>
                <p className="text-[17px] font-semibold">{person?.name ?? 'Elige una persona'}</p>
              </div>
              <ChevronRight size={18} className="text-ink3" />
            </Press>
            <Segmented
              id="debtdir"
              className="mt-2.5"
              value={dir}
              onChange={(d) => { setDir(d); setExcessMode(null); }}
              options={[{ value: 'out', label: 'Le dejo / pago yo' }, { value: 'in', label: 'Me devuelve / me deja' }]}
            />
            {excess > 0 && (
              <div className="mt-2.5 rounded-[18px] bg-surface p-3">
                <p className="px-1 pb-2 text-[14px]">
                  {dir === 'in'
                    ? <>Te devuelve <span className="money font-semibold">{fmt(excess)}</span> más de lo que te debía. ¿Y la diferencia?</>
                    : <>Le pagas <span className="money font-semibold">{fmt(excess)}</span> más de lo que le debías. ¿Y la diferencia?</>}
                </p>
                <Segmented
                  id="excess"
                  value={keepExcess ? 'keep' : 'debt'}
                  onChange={setExcessMode}
                  options={dir === 'in'
                    ? [{ value: 'keep', label: 'Me la quedo' }, { value: 'debt', label: 'Se la devolveré' }]
                    : [{ value: 'debt', label: 'Me la devolverá' }, { value: 'keep', label: 'Se la regalo' }]}
                />
              </div>
            )}
            {debtAfter && (
              <p className="px-1 pt-2.5 text-[13px] text-ink2">
                {keepExcess
                  ? <>Quedaréis en paz y <span className="money font-semibold">{fmt(excess)}</span> {dir === 'in' ? 'cuentan como ingreso tuyo' : 'cuentan como gasto (un regalo)'}.</>
                  : <>
                    {debtAfter.after === 0 ? 'Quedaréis en paz.' : debtAfter.after > 0 ? <>Después, {person?.name} te deberá <span className="money font-semibold">{fmt(debtAfter.after)}</span>.</> : <>Después, le deberás <span className="money font-semibold">{fmt(-debtAfter.after)}</span> a {person?.name}.</>}
                    {' '}No cuenta como gasto ni ingreso.
                  </>}
              </p>
            )}
          </>
        )}

        {/* Nota: una fila, siempre a la vista */}
        <div ref={noteBox} className="mt-4 scroll-mt-2 overflow-hidden rounded-[18px] bg-surface ring-accent/60 transition-shadow focus-within:ring-2">
          <div className="flex items-center gap-3 px-4">
            <span className={note ? 'text-accent' : 'text-ink3'}><Edit size={18} /></span>
            <input
              type="text"
              className="min-w-0 flex-1 bg-transparent py-3 text-[16px] outline-none placeholder:text-ink3"
              ref={noteRef}
              onFocus={showNote}
              placeholder="Nota: Mercadona, cena con Laura…"
              value={note}
              onChange={(e) => { noteTouched.current = true; setNote(e.target.value); }}
              enterKeyHint="done"
              onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
            />
            {note && <button onClick={() => setNote('')} className="p-1 text-ink3" aria-label="Borrar nota"><Close size={16} /></button>}
          </div>
          <AnimatePresence>
            {suggestions.length > 0 && (
              <motion.div initial={{ opacity: 0, y: -6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} className="no-scrollbar flex gap-2 overflow-x-auto px-4 pb-3">
                {suggestions.map((s) => {
                  const c = s.categoryId != null ? catMap.get(s.categoryId) : undefined;
                  return (
                    <Press key={s.note} scale={0.92} onPointerDown={(e) => e.preventDefault()} onClick={() => { setNote(s.note); if (c) setCategoryId(c.id); }} className="flex shrink-0 items-center gap-1.5 rounded-full bg-ink/[0.06] px-3 py-1.5 text-[14px]">
                      {c && <span style={{ color: c.color }}><CatIcon name={c.icon} size={14} /></span>}
                      {s.note}
                    </Press>
                  );
                })}
              </motion.div>
            )}
          </AnimatePresence>
        </div>

        {/* Detalles: una fila cada uno, con lo de siempre a un toque */}
        <div className="divide-hair mt-2.5 overflow-hidden rounded-[18px] bg-surface">
          {type !== 'transfer' && (
            <div className="flex items-center gap-2.5 py-1.5 pl-4">
              <span className="w-[78px] shrink-0 whitespace-nowrap text-[14px] text-ink2">{type === 'debt' ? (dir === 'out' ? 'Sale de' : 'Entra en') : type === 'income' ? 'Entra en' : 'Pagado con'}</span>
              <div className="no-scrollbar flex min-w-0 flex-1 gap-1.5 overflow-x-auto pr-4">
                {quickWallets.map((w) => (
                  <Press key={w.id} scale={0.9} onClick={() => setWalletId(w.id)} className={`flex shrink-0 items-center gap-1.5 rounded-full py-1 pl-1 pr-3 text-[14px] font-semibold transition-colors ${walletId === w.id ? 'bg-ink text-paper' : 'bg-ink/[0.06] text-ink2'}`}>
                    <Tile icon={w.icon} color={w.color} size={22} active={walletId === w.id} />
                    {w.name}
                    {w.shared && <UserMultiple size={13} className="opacity-70" />}
                  </Press>
                ))}
                {sourceWallets.length > quickWallets.length && (
                  <Press scale={0.9} onClick={() => setSheet('wallet')} className="shrink-0 rounded-full bg-ink/[0.06] px-3 py-1 text-[14px] font-semibold text-ink2">Más</Press>
                )}
              </div>
            </div>
          )}
          <div className="flex items-center gap-2.5 py-1.5 pl-4 pr-4">
            <span className="w-[78px] shrink-0 whitespace-nowrap text-[14px] text-ink2">Fecha</span>
            <div className="flex flex-1 gap-1.5">
              {[todayISO(), addDays(todayISO(), -1)].map((d, i) => (
                <Press key={d} scale={0.9} onClick={() => setDate(d)} className={`rounded-full px-3 py-1 text-[14px] font-semibold transition-colors ${date === d ? 'bg-ink text-paper' : 'bg-ink/[0.06] text-ink2'}`}>
                  {i === 0 ? 'Hoy' : 'Ayer'}
                </Press>
              ))}
              <label className={`relative rounded-full px-3 py-1 text-[14px] font-semibold ${date !== todayISO() && date !== addDays(todayISO(), -1) ? 'bg-ink text-paper' : 'bg-ink/[0.06] text-ink2'}`}>
                {date !== todayISO() && date !== addDays(todayISO(), -1) ? dayLabel(date).replace(/^[^,]+, /, '') : 'Otra'}
                <input type="date" value={date} onChange={(e) => e.target.value && setDate(e.target.value)} className="date-overlay absolute inset-0 opacity-0" aria-label="Elegir fecha" />
              </label>
            </div>
          </div>

          {/* ¿De quién es este gasto? Todo tuyo, a medias, una parte o todo de otra persona (préstamo) */}
          {type === 'expense' && locked && (
            <div className="flex items-start gap-2.5 px-4 py-1.5">
              <span className="w-[78px] shrink-0 whitespace-nowrap text-[14px] text-ink2">De quién</span>
              <p className="text-[13px] text-ink2">
                Repartido en partes distintas: tu parte <span className="money font-semibold">{fmt(cents - share)}</span> · {andList(origParts.current.map((p) => `${personMap.get(p.personId!)?.name ?? '?'} ${fmt(p.amount)}`))}.
                <span className="block text-ink3">Ese reparto no se puede recalcular aquí. Puedes cambiar la nota, la fecha o la categoría; para cambiar importes, bórralo y apúntalo de nuevo.</span>
              </p>
            </div>
          )}
          {type === 'expense' && !locked && (
            <div className="py-1.5">
              <div className="flex items-start gap-2.5 pl-4">
                <span className="w-[78px] pt-1 shrink-0 whitespace-nowrap text-[14px] text-ink2">De quién</span>
                <div className="flex min-w-0 flex-1 flex-wrap gap-1.5 pr-4">
                  {SPLITS.map(([v, label]) => {
                    const on = split === v;
                    return (
                      <Press
                        key={v}
                        scale={0.9}
                        // Tocar otra vez la opción elegida la quita (vuelve a «Mío»)
                        onClick={() => {
                          blurActive();
                          const next = on && v !== 'mine' ? 'mine' : v;
                          // Keep the people already chosen when switching between one person and several
                          if (next === 'equal' && group.length === 0 && sharePerson != null) setGroup([sharePerson]);
                          if (next !== 'equal' && next !== 'mine' && sharePerson == null && group.length) setSharePerson(group[0]);
                          setSplit(next);
                        }}
                        className={`shrink-0 rounded-full px-3 py-1 text-[14px] font-semibold transition-colors ${on ? 'bg-ink text-paper' : 'bg-ink/[0.06] text-ink2'}`}
                      >
                        {label}
                      </Press>
                    );
                  })}
                </div>
              </div>
              <AnimatePresence initial={false}>
                {split !== 'mine' && (
                  <motion.div initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} className="overflow-hidden">
                    <div className="no-scrollbar flex items-center gap-1.5 overflow-x-auto px-4 pt-2">
                      <span className="shrink-0 pr-1 text-[13px] text-ink3">{split === 'equal' ? 'Tú y' : 'Te lo debe'}</span>
                      {quickPeople.map((p) => {
                        const on = split === 'equal' ? group.includes(p.id!) : sharePerson === p.id;
                        return (
                          <Press key={p.id} scale={0.92} aria-pressed={on} onClick={() => (split === 'equal' ? toggleGroup(p.id!) : setSharePerson(on ? undefined : p.id))} className={`flex shrink-0 items-center gap-1.5 rounded-full py-1 pl-1 pr-3 text-[14px] font-semibold transition-colors ${on ? 'bg-ink text-paper' : 'bg-ink/[0.06] text-ink2'}`}>
                            <Avatar name={p.name} color={p.color} size={22} />
                            {p.name}
                          </Press>
                        );
                      })}
                      <Press scale={0.92} onClick={() => { blurActive(); setSheet('sharePerson'); }} className="flex shrink-0 items-center gap-1 rounded-full border border-dashed border-ink/25 px-3 py-1 text-[14px] font-semibold text-ink2">
                        <Add size={14} /> {quickPeople.length ? 'Otra' : 'Elegir'}
                      </Press>
                    </div>
                    {split === 'part' && (
                      <div className="px-4 pt-2">
                        <input
                          type="text"
                          inputMode="decimal"
                          enterKeyHint="done"
                          className="w-full rounded-full bg-ink/[0.06] px-4 py-2 text-[16px] outline-none placeholder:text-ink3"
                          placeholder="¿Cuánto te debe?"
                          value={shareExpr}
                          onChange={(e) => setShareExpr(e.target.value.replace(/[^\d.,]/g, ''))}
                          onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
                        />
                      </div>
                    )}
                    {equal && cents > 0 && shares.each > 0 && (
                      <p className="px-4 pt-2 text-[13px] text-ink2">
                        Tu parte <span className="money font-semibold">{fmt(shares.mine)}</span> · {group.length === 1 ? `${personMap.get(group[0])?.name ?? 'Esa persona'} te debe` : `Cada uno te debe`} <span className="money font-semibold">{fmt(shares.each)}</span>
                        {group.length > 1 && <span className="text-ink3"> ({group.map((pid) => personMap.get(pid)?.name).filter(Boolean).join(', ')})</span>}
                        {shares.mine !== shares.each && <span className="block text-ink3">Los céntimos que sobran van a tu parte.</span>}
                      </p>
                    )}
                    {!equal && cents > 0 && share > 0 && (
                      <p className="px-4 pt-2 text-[13px] text-ink2">
                        {allOwed
                          ? <>No es gasto tuyo: {personMap.get(sharePerson!)?.name ?? 'esa persona'} te deberá <span className="money font-semibold">{fmt(cents)}</span></>
                          : <>Tu gasto <span className="money font-semibold">{fmt(cents - share)}</span> · {personMap.get(sharePerson!)?.name ?? 'Te'} te debe <span className="money font-semibold">{fmt(share)}</span></>}
                      </p>
                    )}
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
          )}

          {/* Repetir y foto, juntos en una fila */}
          <div className="flex items-center gap-2 px-4 py-1.5">
            {type !== 'debt' && (rec ? (
              <Press scale={0.92} onClick={() => nav.push({ name: 'recurringEdit', id: rec.id! })} className="flex items-center gap-1.5 rounded-full bg-accent/10 px-3 py-1 text-[14px] font-semibold text-accent">
                <Repeat size={15} /> {rec.active ? FREQ_LABEL[rec.frequency] : 'En pausa'}
              </Press>
            ) : (
              <Press scale={0.92} onClick={() => { blurActive(); setSheet('repeat'); }} className={`flex items-center gap-1.5 rounded-full px-3 py-1 text-[14px] font-semibold ${repeat ? 'bg-accent/10 text-accent' : 'bg-ink/[0.06] text-ink2'}`}>
                <Repeat size={15} /> {repeat ? FREQ_LABEL[repeat] : 'Repetir'}
              </Press>
            ))}
            {photoUrl ? (
              <Press scale={0.92} onClick={() => setViewPhoto(true)} className="flex items-center gap-1.5 rounded-full bg-ink/[0.06] py-0.5 pl-0.5 pr-3 text-[14px] font-semibold text-ink2">
                <img src={photoUrl} className="h-6 w-6 rounded-full object-cover" alt="Foto adjunta" /> Foto
              </Press>
            ) : (
              <label className="flex items-center gap-1.5 rounded-full bg-ink/[0.06] px-3 py-1 text-[14px] font-semibold text-ink2">
                <Camera size={15} /> Foto del ticket
                <input type="file" accept="image/*" className="hidden" onChange={onPhoto} />
              </label>
            )}
          </div>
        </div>
        {date > todayISO() && <p className="px-1 pt-2 text-[13px] text-ink3">Fecha futura: aparecerá en «Próximos» y no contará hasta ese día.</p>}

        {/* Cartera compartida: algo que no quieres que vea tu pareja */}
        {house && house.members.length > 1 && (wallet?.shared || toWallet?.shared) && (
          <Press scale={0.99} onClick={() => setPriv((v) => !v)} className="mt-2.5 flex w-full items-center gap-3 rounded-[18px] bg-surface px-4 py-2.5 text-left">
            <span className={priv ? 'text-accent' : 'text-ink3'}><Locked size={18} /></span>
            <span className="flex-1">
              <span className="block text-[15px]">Solo para mí</span>
              <span className="block text-[12px] text-ink3">{priv ? `${partnerName()} no lo verá` : `«${(wallet?.shared ? wallet : toWallet)?.name}» es compartida: ${partnerName()} lo verá`}</span>
            </span>
            <span className={`flex h-[28px] w-[46px] items-center rounded-full p-[3px] transition-colors ${priv ? 'bg-accent' : 'bg-ink/15'}`}>
              <motion.span layout transition={spring} className={`h-[22px] w-[22px] rounded-full bg-white shadow ${priv ? 'ml-auto' : ''}`} />
            </span>
          </Press>
        )}
      </div>

      {/* Mientras escribes no hay botón abajo (deja sitio; el «Guardar» de arriba sigue a mano) */}
      {!typing && (
        <div className="pb-safe border-t px-4 pt-2.5 hair">
          {/* Si falta algo, el propio botón lo dice */}
          <Press scale={0.97} onClick={save} className={`mb-1 flex h-[50px] w-full items-center justify-center gap-2 rounded-full text-[16px] font-semibold transition-colors ${valid ? 'bg-accent text-white' : 'bg-ink/[0.08] text-ink3'}`}>
            {valid ? <><Checkmark size={20} /> {isNew ? (allOwed ? 'Guardar préstamo' : SAVE[type]) : 'Guardar cambios'}</> : missing || SAVE[type]}
          </Press>
        </div>
      )}

      {/* Hojas de selección */}
      <AnimatePresence>
        {sheet === 'category' && (
          <CategorySheet key="cat" type={catType} value={categoryId} onPick={(c) => { setSheet(null); pickCategory(c); }} onClose={() => setSheet(null)} />
        )}
        {(sheet === 'person' || sheet === 'sharePerson') && (
          <PersonSheet key="person" value={sheet === 'person' ? personId : split === 'equal' ? undefined : sharePerson} onPick={(p) => { if (sheet === 'person') setPersonId(p); else if (split === 'equal') setGroup((g) => (g.includes(p) ? g : [...g, p])); else setSharePerson(p); setSheet(null); }} onClose={() => setSheet(null)} people={people} />
        )}
        {(sheet === 'wallet' || sheet === 'to' || sheet === 'repeat') && (
          <Sheet key="opts" onClose={() => setSheet(null)} title={sheet === 'repeat' ? 'Repetir' : sheet === 'to' ? 'Hacia' : 'Cartera'}>
            <div className="pb-safe overflow-y-auto px-4 pt-2">
              <div className="divide-hair overflow-hidden rounded-[22px] bg-surface">
                {sheet === 'repeat'
                  ? (['', ...Object.keys(FREQ_LABEL)] as (Frequency | '')[]).map((f) => (
                      <OptionRow key={f} selected={repeat === f} onClick={() => { setRepeat(f); setSheet(null); }} icon={<Repeat size={18} />}>{f ? FREQ_LABEL[f] : 'No se repite'}</OptionRow>
                    ))
                  : (sheet === 'to' ? wallets : sourceWallets)
                      .filter((w) => (sheet === 'to' ? w.id !== walletId : true))
                      .map((w) => (
                        <OptionRow
                          key={w.id}
                          selected={(sheet === 'to' ? toWalletId : walletId) === w.id}
                          onClick={() => {
                            if (sheet === 'to') setToWalletId(w.id);
                            else {
                              setWalletId(w.id);
                              if (toWalletId === w.id) setToWalletId(wallets.find((x) => x.id !== w.id)?.id);
                            }
                            setSheet(null);
                          }}
                          icon={<Tile icon={w.icon} color={w.color} size={34} />}
                        >
                          {w.name}
                        </OptionRow>
                      ))}
              </div>
            </div>
          </Sheet>
        )}
      </AnimatePresence>

      {viewPhoto && photoUrl && (
        <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="fixed inset-0 z-50 flex flex-col items-center justify-center gap-4 bg-black/90 p-4" onClick={() => setViewPhoto(false)}>
          <img src={photoUrl} className="max-h-[75dvh] max-w-full rounded-2xl" alt="Foto adjunta" />
          <button className="btn bg-white/10 text-white" onClick={(e) => { e.stopPropagation(); setPhoto(undefined); setViewPhoto(false); }}>Quitar foto</button>
        </motion.div>
      )}
    </Sheet>
  );
}

// ---------- Selector de categoría: búsqueda + cuadrícula + subcategorías ----------
function CategorySheet({ type, value, onPick, onClose }: { type: 'expense' | 'income'; value?: number; onPick: (id: number) => void; onClose: () => void }) {
  const { categories } = useData();
  const nav = useNav();
  const [q, setQ] = useState('');
  const [open, setOpen] = useState<Category | null>(null);
  const parents = categories.filter((c) => c.type === type && c.parentId == null);
  const subsOf = (id: number) => categories.filter((c) => c.parentId === id);
  const results = q.trim() ? categories.filter((c) => c.type === type && c.name.toLowerCase().includes(q.trim().toLowerCase())) : null;

  return (
    <Sheet onClose={onClose} title={open ? open.name : 'Categoría'} full>
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-4 pb-8">
        {!open && (
          <div className="relative mb-4 mt-1">
            <Search size={18} className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-ink3" />
            <input className="field rounded-full pl-11" placeholder="Buscar categoría" value={q} onChange={(e) => setQ(e.target.value)} type="text" />
          </div>
        )}
        <AnimatePresence mode="wait">
          {results ? (
            <motion.div key="r" initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="divide-hair overflow-hidden rounded-[22px] bg-surface">
              {results.map((c) => (
                <OptionRow key={c.id} selected={value === c.id} onClick={() => onPick(c.id!)} icon={<Tile icon={c.icon} color={c.color} size={34} />}>{c.name}</OptionRow>
              ))}
              {results.length === 0 && <p className="p-4 text-[14px] text-ink3">Ninguna coincide.</p>}
            </motion.div>
          ) : open ? (
            <motion.div key="sub" initial={{ opacity: 0, x: 20 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: 20 }}>
              <Press scale={0.96} onClick={() => setOpen(null)} className="mb-3 flex items-center gap-1 text-[14px] font-semibold text-ink2"><ChevronLeft size={16} /> Todas las categorías</Press>
              <div className="divide-hair overflow-hidden rounded-[22px] bg-surface">
                <OptionRow selected={value === open.id} onClick={() => onPick(open.id!)} icon={<Tile icon={open.icon} color={open.color} size={34} />}>
                  {open.name} <span className="text-ink3">· en general</span>
                </OptionRow>
                {subsOf(open.id!).map((s) => (
                  <OptionRow key={s.id} selected={value === s.id} onClick={() => onPick(s.id!)} icon={<Tile icon={s.icon} color={s.color} size={34} />}>{s.name}</OptionRow>
                ))}
              </div>
              <Press scale={0.97} onClick={() => nav.push({ name: 'categoryEdit', parentId: open.id, type })} className="mt-3 flex items-center gap-2 px-1 text-[14px] font-semibold text-accent"><Add size={16} /> Nueva subcategoría</Press>
            </motion.div>
          ) : (
            <motion.div key="grid" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0, x: -20 }} className="grid grid-cols-4 gap-x-2 gap-y-4">
              {parents.map((c) => {
                const subs = subsOf(c.id!);
                const active = value === c.id || subs.some((s) => s.id === value);
                return (
                  <Press key={c.id} scale={0.88} onClick={() => (subs.length ? setOpen(c) : onPick(c.id!))} className="flex flex-col items-center gap-1.5">
                    <span className="relative">
                      <Tile icon={c.icon} color={c.color} size={56} active={active} />
                      {subs.length > 0 && <span className="absolute -bottom-1 -right-1 flex h-5 min-w-5 items-center justify-center rounded-full bg-paper px-1 text-[11px] font-semibold text-ink2 shadow">{subs.length}</span>}
                    </span>
                    <span className={`line-clamp-2 text-center text-[12px] leading-tight ${active ? 'font-semibold' : 'text-ink2'}`}>{c.name}</span>
                  </Press>
                );
              })}
              <Press scale={0.88} onClick={() => nav.push({ name: 'categoryEdit', type, parentId: null })} className="flex flex-col items-center gap-1.5">
                <span className="flex h-14 w-14 items-center justify-center rounded-[19px] border-[1.5px] border-dashed border-ink/20 text-ink3"><Add size={22} /></span>
                <span className="text-[12px] text-ink3">Nueva</span>
              </Press>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </Sheet>
  );
}

// ---------- Selector de persona (con alta rápida) ----------
function PersonSheet({ value, onPick, onClose, people }: { value?: number; onPick: (id: number) => void; onClose: () => void; people: { id?: number; name: string; color: string; archived?: boolean }[] }) {
  const { txs } = useData();
  const [name, setName] = useState('');
  const bal = useMemo(() => personBalances(txs), [txs]);
  async function add() {
    const n = name.trim();
    if (!n) return;
    const id = await db.people.add({ name: n, color: PALETTE[people.length % PALETTE.length] });
    onPick(id);
  }
  return (
    <Sheet onClose={onClose} title="¿Con quién?">
      <div className="pb-safe overflow-y-auto px-4 pt-2">
        <div className="mb-3 flex gap-2">
          <input className="field" placeholder="Nombre: Mamá, Laura…" value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && add()} type="text" />
          <Press scale={0.9} onClick={add} className="flex w-14 shrink-0 items-center justify-center rounded-2xl bg-ink text-paper" aria-label="Añadir persona"><Add size={22} /></Press>
        </div>
        {people.filter((p) => !p.archived).length > 0 && (
          <div className="divide-hair overflow-hidden rounded-[22px] bg-surface">
            {people.filter((p) => !p.archived).map((p) => {
              const b = bal.get(p.id!) ?? 0;
              return (
                <OptionRow key={p.id} selected={value === p.id} onClick={() => onPick(p.id!)} icon={<Avatar name={p.name} color={p.color} size={34} />}>
                  {p.name}
                  {b !== 0 && <span className="money ml-2 text-[13px] text-ink3">{b > 0 ? `te debe ${fmt(b)}` : `le debes ${fmt(-b)}`}</span>}
                </OptionRow>
              );
            })}
          </div>
        )}
      </div>
    </Sheet>
  );
}

export function Avatar({ name, color = '#6B6760', size = 40 }: { name?: string; color?: string; size?: number }) {
  return (
    <span className="flex shrink-0 items-center justify-center rounded-full font-semibold text-white" style={{ width: size, height: size, background: name ? color : 'rgb(var(--ink) / 0.12)', fontSize: size * 0.42 }}>
      {name ? name.trim()[0]?.toUpperCase() : <UserMultiple size={size * 0.5} />}
    </span>
  );
}

function WalletCard({ label, w, onClick }: { label: string; w?: { name: string; icon: string; color: string }; onClick: () => void }) {
  return (
    <Press scale={0.95} onClick={onClick} className="flex flex-1 flex-col items-start gap-3 rounded-[22px] bg-surface p-4 text-left">
      <span className="text-[12px] font-semibold text-ink3">{label}</span>
      {w ? <Tile icon={w.icon} color={w.color} size={40} /> : <WalletIcon size={24} />}
      <span className="text-[15px] font-semibold">{w?.name ?? 'Elegir'}</span>
    </Press>
  );
}

function OptionRow({ children, icon, selected, onClick }: { children: ReactNode; icon: ReactNode; selected: boolean; onClick: () => void }) {
  return (
    <Press scale={0.98} onClick={onClick} className="flex w-full items-center gap-3 px-4 py-3 text-left">
      <span className="text-ink2">{icon}</span>
      <span className="flex-1 text-[16px]">{children}</span>
      {selected && <motion.span initial={{ scale: 0 }} animate={{ scale: 1 }} transition={spring} className="text-accent"><Checkmark size={20} /></motion.span>}
    </Press>
  );
}

/** Subcategorías de la categoría elegida: elegir, crear y borrar sin salir del formulario. */
function SubcategoryBar({ parent, subs, value, onPick }: { parent: Category; subs: Category[]; value?: number; onPick: (id: number) => void }) {
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState('');

  async function create() {
    const n = name.trim();
    if (!n) return setAdding(false);
    const id = await db.categories.add({ name: n, icon: parent.icon, color: parent.color, type: parent.type, parentId: parent.id!, order: subs.length });
    setName('');
    setAdding(false);
    onPick(id);
    toast(`«${n}» creada`);
  }

  async function remove(c: Category) {
    const n = await db.transactions.where('categoryId').equals(c.id!).count();
    if (!(await confirmDialog(`¿Borrar «${c.name}»?`, { message: n ? `Sus ${n} movimiento${n > 1 ? 's' : ''} pasarán a «${parent.name}».` : undefined, confirm: 'Borrar' }))) return;
    await db.transaction('rw', db.categories, db.transactions, db.budgets, async () => {
      await db.transactions.where('categoryId').equals(c.id!).modify({ categoryId: parent.id });
      await db.categories.delete(c.id!);
      await db.budgets.toCollection().modify((b) => { b.categoryIds = b.categoryIds.filter((x) => x !== c.id); });
    });
    if (value === c.id) onPick(parent.id!);
    if (subs.length <= 1) setEditing(false);
  }

  const chip = 'flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1.5 text-[13.5px] transition-colors';
  return (
    <motion.div initial={{ opacity: 0, y: -6 }} animate={{ opacity: 1, y: 0 }} className="no-scrollbar -mx-4 flex items-center gap-2 overflow-x-auto px-4 pt-3">
      {[parent, ...subs].map((c, i) => {
        const on = value === c.id;
        return (
          <motion.div key={c.id} layout className="relative shrink-0">
            <Press scale={0.92} onClick={() => (editing && i > 0 ? remove(c) : onPick(c.id!))} className={`${chip} ${on && !editing ? 'text-white' : 'bg-surface text-ink2'} ${editing && i > 0 ? 'pr-2 ring-1 ring-accent/40' : ''}`} style={on && !editing ? { background: c.color } : undefined}>
              <CatIcon name={c.icon} size={15} />
              {i === 0 ? 'General' : c.name}
              {editing && i > 0 && <span className="ml-0.5 flex h-4 w-4 items-center justify-center rounded-full bg-accent text-white"><Close size={12} /></span>}
            </Press>
          </motion.div>
        );
      })}
      {adding ? (
        <form onSubmit={(e) => { e.preventDefault(); create(); }} className="flex shrink-0 items-center gap-1 rounded-full bg-surface py-1 pl-3 pr-1 ring-1 ring-ink/15">
          <input autoFocus type="text" value={name} onChange={(e) => setName(e.target.value)} onBlur={() => !name.trim() && setAdding(false)} placeholder={`Nueva en ${parent.name}`} enterKeyHint="done" className="w-36 bg-transparent text-[14px] outline-none placeholder:text-ink3" />
          <button type="submit" className="flex h-7 w-7 items-center justify-center rounded-full bg-ink text-paper" aria-label="Crear"><Checkmark size={16} /></button>
        </form>
      ) : !editing && (
        <Press scale={0.92} onClick={() => setAdding(true)} className={`${chip} border border-dashed border-ink/25 text-ink2`}>
          <Add size={15} /> Subcategoría
        </Press>
      )}
      {subs.length > 0 && !adding && (
        <Press scale={0.92} onClick={() => setEditing((v) => !v)} className={`${chip} font-semibold ${editing ? 'bg-ink text-paper' : 'text-ink3'}`}>
          {editing ? 'Listo' : 'Editar'}
        </Press>
      )}
    </motion.div>
  );
}
