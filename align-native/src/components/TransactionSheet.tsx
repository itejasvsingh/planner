import { Keyboard, Modal, Platform, View, ScrollView, KeyboardAvoidingView } from 'react-native';
import { Text, TextInput } from '@/components/ui/text';
import { Pressable } from '@/components/ui/pressable';
import { Colors, Radius, Type } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { useSheetBottom } from '@/lib/bottom-space';
import { ChevronDown, ChevronUp, MapPin, X, Trash2 } from 'lucide-react-native';
import { useState, useEffect, useMemo, useRef } from 'react';
import SegmentedControl from './SegmentedControl';
import { DEFAULT_CATEGORY, categoriesFor, kindForType, resolveCategory, tintColors, type CategoryKind } from '@/lib/categories';
import CategoryPicker from './CategoryPicker';
import { DatePick } from './form/QuickPick';
import { usePhone } from '@/lib/phone-context';
import { useCards } from '@/lib/cards-store';
import SplitSection from './SplitSection';
import { buildSplit, draftFrom, emptyDraft, splitOf, type SplitDraft } from '@/lib/splits';
import { useCategoryConfig } from '@/lib/use-category-config';
import { geoSupported, getPosition } from '@/lib/geo';
import { isLatLng, nearestPlace, type LatLng } from '@/lib/places';
import { savePlace, usePlaces } from '@/lib/places-store';
import { autoPlace, placeAfterSaving } from '@/lib/auto-place';
import PlacesMap from '@/components/finance/PlacesMap';
import { quickPicks, type QuickPick } from '@/lib/quick-picks';
import { dayLabel } from '@/lib/dates';
import { knownCategory } from '@/lib/quick-parse';
import { parseTags, refundPatches, refundTargets, tagsText } from '@/lib/refunds';

const pad = (n: number) => String(n).padStart(2, '0');
const dateToKey = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const keyToDate = (k: string) => {
    const [y, m, d] = (k || dateToKey(new Date())).split('-').map(Number);
    return new Date(y, (m || 1) - 1, d || 1);
};
const formatClock = (hhmm: string) => {
    const [h, m] = hhmm.split(':').map(Number);
    return `${h % 12 || 12}:${pad(m)} ${h < 12 ? 'AM' : 'PM'}`;
};
const SOURCE_NAME: Record<string, string> = { sms: 'SMS', email: 'email', gmail: 'Gmail', statement: 'a statement' };

interface TransactionSheetProps {
    visible: boolean;
    onClose: () => void;
    item: any | null; // null means adding a new item
    /** Friends you've split with, most recent first. */
    friends?: string[];
    /** Group names used on earlier splits, for one-tap tagging. */
    groups?: string[];
    groupDrafts?: Record<string, SplitDraft>;
    /** Adding from Money → Split: start with "Split with friends" on. */
    startSplit?: boolean;
    /** All transactions and a way to change another one: lets a refund be linked to the spend it reverses. */
    items?: any[];
    /** Before saving a new expense: how it moves that category's budget (null when there's nothing to say). */
    awareness?: (category: string, amount: number) => string | null;
    onPatchItem?: (id: string, patch: Record<string, unknown>) => void | Promise<unknown>;
    /** `pin`: where a new expense was made, when the phone hadn't answered yet as it was saved. */
    onSave: (updates: any, later?: { pin?: ReturnType<typeof autoPlace> }) => Promise<void>;
    onDelete?: (id: string) => Promise<void>;
    /** "Not the same?" on an entry joined to the bank's record of it. */
    onSeparate?: (id: string) => Promise<void>;
}

export default function TransactionSheet({ visible, onClose, item, onSave, onDelete, onSeparate, items = [], awareness, onPatchItem, friends = [], groups = [], groupDrafts, startSplit = false }: TransactionSheetProps) {
    const { isDark } = useTheme();
    const sheetBottom = useSheetBottom();
    const c = isDark ? Colors.dark : Colors.light;
    const { config: categoryConfig, merchantRule } = useCategoryConfig();
    // Once you pick a category yourself, typing a known merchant doesn't change it
    const [categoryTouched, setCategoryTouched] = useState(false);

    const [type, setType] = useState('expense');
    const [title, setTitle] = useState('');
    const [amount, setAmount] = useState('');
    const [category, setCategory] = useState(DEFAULT_CATEGORY.expense);
    const [date, setDate] = useState('');
    const [time, setTime] = useState('');
    const [isRecurring, setIsRecurring] = useState(false);
    const [isSplit, setIsSplit] = useState(false);
    const [cardLast4, setCardLast4] = useState<string | null>(null);
    const [disputed, setDisputed] = useState(false);
    const [bookmarked, setBookmarked] = useState(false);
    const [note, setNote] = useState('');
    const [tagInput, setTagInput] = useState('');
    const [refundOf, setRefundOf] = useState<string | null>(null);
    // Bookmark, leave out, monthly bill and split live under "More options", open only when one of them is on
    const [moreOpen, setMoreOpen] = useState(false);
    // Where it was spent: a pin (from your location or a saved place) and its name
    const savedPlaces = usePlaces();
    const [place, setPlace] = useState<LatLng | null>(null);
    const [placeName, setPlaceName] = useState('');
    const [placeBusy, setPlaceBusy] = useState(false);
    const [placeError, setPlaceError] = useState('');
    const [showMap, setShowMap] = useState(false);
    const [placeAuto, setPlaceAuto] = useState(false);
    const placeTouched = useRef(false);
    const pin = useRef<ReturnType<typeof autoPlace> | null>(null);
    const amountRef = useRef<TextInput>(null);
    const saving = useRef(false);
    // Opening "More options" (or turning Split on) scrolls down so what appeared is in view
    const formScroll = useRef<ScrollView>(null);
    const scrollWhenGrown = useRef(false);
    // Adding: "More options" opens at its top, where the date and the card are
    const moreTop = useRef(0);
    const scrollToMore = useRef(false);
    const [excluded, setExcluded] = useState(false);
    const { phone } = usePhone();
    const cardData = useCards(phone);
        // Payment methods: cards and accounts
    const cardChoices = [
        ...(cardData?.cards || []).filter(k => (!k.hidden || k.last4 === item?.cardLast4)),
        ...(cardData?.accounts || []),
    ]
        .filter((k: any, i: number, all: any[]) => {
            const id = k.last4 || k.issuerName || k.bankName || k.name;
            return id && all.findIndex((x: any) => (x.last4 || x.issuerName || x.bankName || x.name) === id) === i;
        })
        .map((k: any) => ({
            key: k.key || k.id,
            label: k.last4 ? `${k.issuerName || k.bankName || k.name || 'Card'} ••${k.last4}` : (k.issuerName || k.bankName || k.name || 'Card'),
            last4: k.last4 || k.issuerName || k.bankName || k.name || null,
        }));
    const [splitDraft, setSplitDraft] = useState<SplitDraft>(emptyDraft);


    const detectedSource = (!!item?.autoDetected || !!item?.bankMatch) && (item.cardLast4 || item.accountLast4) ? String(item.cardLast4 || item.accountLast4) : null;
    const detectedLabel = cardChoices.find(o => o.last4 === detectedSource || String(o.last4 || '').endsWith(detectedSource || '\0'))?.label || `••${detectedSource}`;

    useEffect(() => {
        if (visible) {
            setCategoryTouched(!!item);
            setCardLast4(item?.cardLast4 || null);
            setDisputed(false);
            setBookmarked(item?.bookmarked === true);
            setNote(item?.note || '');
            setTagInput(tagsText(item?.tags));
            setRefundOf(item?.refundOf || null);
            setPlace(isLatLng(item?.place) ? { lat: item.place.lat, lng: item.place.lng } : null);
            setPlaceName(item?.placeName || '');
            setPlaceError('');
            setShowMap(false);
            setPlaceAuto(false);
            placeTouched.current = false;
            // A new expense is pinned where you are now, unless you change it first (or turned automatic pinning off)
            saving.current = false;
            pin.current = item ? null : autoPlace();
            void pin.current?.then(r => { if (r && !placeTouched.current) { setPlace(r.place); if (r.placeName) setPlaceName(r.placeName); setPlaceAuto(true); } });
            setMoreOpen(startSplit || (!!item && (item.bookmarked === true || item.excluded === true || !!item.note || !!item.tags?.length || !!item.refundOf || !!item.isRecurring || !!splitOf(item) || isLatLng(item.place))));
            setExcluded(item?.excluded === true);
            // Keep the time the bank gave (editing must never wipe it)
            setTime(item?.time || '');
            if (item) {
                setType(kindForType(item.type));
                setTitle(item.title || '');
                const split = splitOf(item);
                // A split expense keeps your share as its amount; the form edits the whole bill.
                setAmount(split ? String(split.total) : item.amount ? String(item.amount) : '');
                setCategory(resolveCategory(item.category, kindForType(item.type), categoryConfig).name);
                setDate(item.date || dateToKey(new Date()));
                setIsRecurring(!!item.isRecurring);
                setIsSplit(!!split || startSplit);
                setSplitDraft(split ? draftFrom(split) : emptyDraft());
            } else {
                setType('expense');
                setTitle('');
                setAmount('');
                setCategory(DEFAULT_CATEGORY.expense);
                setDate(dateToKey(new Date()));
                setIsRecurring(false);
                setIsSplit(startSplit);
                setSplitDraft(emptyDraft());
            }
        }
        // Category config is read only when the sheet opens; re-running on a background sync would reset the form.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [visible, item]);

    // Update default category when type changes
    useEffect(() => {
        if (!item) {
            // Keep a category that fits the new type (e.g. one a payee rule just picked)
            setCategory(prev => (categoriesFor(type as CategoryKind, categoryConfig).some(k => k.name === prev) ? prev : DEFAULT_CATEGORY[type as CategoryKind] ?? DEFAULT_CATEGORY.expense));
        }
    }, [type, item, categoryConfig]);

    const splitError = isSplit && type === 'expense' ? buildSplit(parseFloat(amount) || 0, splitDraft).error : undefined;
    const splitInvalid = !!splitError;
    const amountOk = item ? !!amount : parseFloat(amount) > 0;
    // A new one needs only an amount: without a name it's called after its category
    const canSave = amountOk && (!item || !!title) && !splitInvalid;

    // What you add most, one tap away
    const picks = useMemo(() => (visible && !item ? quickPicks(items) : []), [visible, item, items]);
    const tapPick = (p: QuickPick) => {
        const rule = merchantRule(p.title);
        const nextType = rule?.transfer ? 'transfer' : 'expense';
        const nextCategory = resolveCategory(rule?.category || p.category, nextType, categoryConfig).name;
        // With the amount typed, the tap saves it. Before that, or while splitting, it only fills in the name
        if (parseFloat(amount) > 0 && !isSplit) return void handleSave({ title: p.title, type: nextType, category: nextCategory });
        setTitle(p.title);
        setType(nextType);
        setCategory(nextCategory);
        setCategoryTouched(true);
        amountRef.current?.focus();
    };

    const handleSave = async (chosen: { title?: string; type?: string; category?: string } = {}) => {
        const kind = chosen.type ?? type;
        const cat = chosen.category ?? category;
        const name = (chosen.title ?? title).trim() || (item ? '' : resolveCategory(cat, kindForType(kind), categoryConfig).name);
        if (!amountOk || !name || saving.current) return;

        const finalAmount = parseFloat(amount) || 0;
        // Where you are now isn't where you were yesterday: only today's expenses are pinned by themselves
        const isToday = date === dateToKey(new Date());
        const elsewhere = !item && placeAuto && !isToday;
        const splitting = isSplit && kind === 'expense';
        const built = splitting ? buildSplit(finalAmount, splitDraft, item ? splitOf(item) : null) : null;
        if (built?.error) return; // shown under the split
        saving.current = true; // a second tap must not add it twice

        const isRefund = kind === 'income' || kind === 'deposit';
        const target = isRefund ? refundOf : null;
        // The spend a refund points at (or no longer points at) shows only what is left
        if ((target || item?.refundOf) && onPatchItem) {
            for (const p of refundPatches(items, item?.id, item?.refundOf, target, finalAmount)) await onPatchItem(p.id, p.patch);
        }
        await onSave({
            type: kind,
            title: name,
            note: note.trim().slice(0, 200),
            tags: parseTags(tagInput),
            refundOf: target,
            amount: built?.split ? built.split.yourShare : finalAmount,
            category: cat,
            date,
            // Only send a time when there is one: an empty value would erase the bank's time
            ...(time ? { time } : {}),
            isRecurring,
            bookmarked,
            excluded,
            place: kind === 'expense' && !elsewhere ? place : null,
            placeName: kind === 'expense' && !elsewhere && (place || placeName.trim()) ? placeName.trim() || null : null,
            ...(isRecurring ? { recurringFrequency: 'monthly' } : {}),
            // Which credit card paid (kept as-is when the choice isn't shown)
            ...(kind === 'expense' && cardChoices.length ? { cardLast4: cardLast4 || null } : {}),
            // Turning a split off clears it, including older shapes
            ...(built?.split ? { split: built.split, splits: [] } : item && splitOf(item) ? { split: null, splits: [] } : {}),
        }, !item && kind === 'expense' && !place && !placeTouched.current && isToday && pin.current ? { pin: placeAfterSaving(pin.current) } : undefined);
        // A place you named becomes a one-tap chip (and names later pins made nearby)
        if (kind === 'expense' && !elsewhere && place && placeName.trim()) void savePlace(placeName, place);
        onClose();
    };

    const handleDelete = async () => {
        if (item?.refundOf && onPatchItem) for (const p of refundPatches(items, item.id, item.refundOf, null, 0)) await onPatchItem(p.id, p.patch);
        if (item && item.id && onDelete) {
            await onDelete(item.id);
        }
        onClose();
    };


    // Editing shows these in the form; adding keeps them under "More options"
    const dateField = (
                        <View style={{ gap: 8 }}>
                            <DatePick value={keyToDate(date)} onChange={d => setDate(dateToKey(d))} mode="past" />
                            {item?.bankMatch ? (
                                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                                    <Text style={{ color: c.textTertiary, fontSize: 12, lineHeight: 17, flex: 1 }}>
                                        Counted once with your {item.bankMatch.bank || 'bank'} {SOURCE_NAME[item.bankMatch.source] || 'message'}: {item.bankMatch.title}
                                    </Text>
                                    {onSeparate ? (
                                        <Pressable accessibilityRole="button" accessibilityLabel="Not the same payment, keep both" onPress={() => { void onSeparate(item.id); onClose(); }} style={{ minHeight: 44, justifyContent: 'center' }}>
                                            <Text style={{ color: c.accent, fontWeight: '700', fontSize: 13 }}>Not the same?</Text>
                                        </Pressable>
                                    ) : null}
                                </View>
                            ) : null}
                            {item?.autoDetected ? (
                                <Text style={{ color: c.textTertiary, fontSize: 12 }}>
                                    {[item.time ? `Recorded at ${formatClock(item.time)}` : 'Recorded automatically', SOURCE_NAME[item.source] ? `from ${SOURCE_NAME[item.source]}` : '', item.ref ? `· ref ${item.ref}` : ''].filter(Boolean).join(' ')}
                                </Text>
                            ) : null}
                        </View>
    );
    const paidField = (
                    <>
                        {/* Paid with: read off the bank alert; only editable if the user says it's wrong */}
                        {type === 'expense' && detectedSource && !disputed && (
                            <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                                <View style={{ flex: 1 }}>
                                    <Text style={[Type.label, { color: c.textSecondary }]}>Paid with</Text>
                                    <Text style={{ color: c.text, fontSize: 15, fontWeight: '600' }}>{detectedLabel}</Text>
                                    <Text style={[Type.caption, { color: c.textTertiary }]}>Detected from your bank alert</Text>
                                </View>
                                <Pressable accessibilityRole="button" accessibilityLabel="Change what this was paid with" hitSlop={8} onPress={() => setDisputed(true)}>
                                    <Text style={{ color: c.accent, fontWeight: '700', fontSize: 14 }}>Wrong?</Text>
                                </Pressable>
                            </View>
                        )}
                        {type === 'expense' && cardChoices.length > 0 && !(detectedSource && !disputed) && (
                            <View style={{ gap: 8 }}>
                                <Text style={[Type.label, { color: c.textSecondary }]}>Paid with</Text>
                                <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
                                    {[{ key: '', label: 'Not a card', last4: null as string | null }, ...cardChoices].map(o => {
                                        const on = (cardLast4 || null) === o.last4;
                                        return (
                                            <Pressable key={o.key} accessibilityRole="button" accessibilityState={{ selected: on }} accessibilityLabel={`Paid with ${o.label}`}
                                                onPress={() => setCardLast4(o.last4)}
                                                style={{ paddingHorizontal: 12, paddingVertical: 7, borderRadius: Radius.pill, borderWidth: 1, borderColor: on ? c.accentFill : c.border, backgroundColor: on ? c.accentFill : c.backgroundElement }}>
                                                <Text style={{ color: on ? c.onAccent : c.text, fontSize: 13, fontWeight: '600' }}>{o.label}</Text>
                                            </Pressable>
                                        );
                                    })}
                                </ScrollView>
                            </View>
                        )}
                    </>
    );

    return (
        <Modal visible={visible} animationType="slide" transparent onRequestClose={onClose}
            // The number pad is up as the sheet opens (Android ignores autoFocus inside a modal)
            onShow={() => { if (!item && Platform.OS !== 'web') setTimeout(() => amountRef.current?.focus(), 80); }}>
            <KeyboardAvoidingView 
                behavior="padding"
                style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.5)', justifyContent: 'flex-end' }}
            >
                <View style={{ backgroundColor: c.background, borderTopLeftRadius: 20, borderTopRightRadius: 20, padding: 16, paddingBottom: sheetBottom, maxHeight: '92%' }}>
                    
                    <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: item ? 16 : 10 }}>
                        <Text style={[Type.title, { color: c.text }]}>{item ? 'Edit transaction' : type === 'income' ? 'Add income' : type === 'transfer' ? 'Add transfer' : 'Add expense'}</Text>
                        <Pressable accessibilityRole="button" accessibilityLabel="Close" hitSlop={8} onPress={onClose} style={{ width: 32, height: 32, alignItems: 'center', justifyContent: 'center', backgroundColor: c.backgroundMuted, borderRadius: Radius.pill }}>
                            <X color={c.textSecondary} size={18} />
                        </Pressable>
                    </View>

                    <ScrollView
                        ref={formScroll}
                        style={{ flexShrink: 1 }}
                        showsVerticalScrollIndicator={false}
                        keyboardShouldPersistTaps="handled"
                        contentContainerStyle={{ gap: item ? 16 : 12, paddingBottom: 4 }}
                        onContentSizeChange={() => { if (scrollToMore.current) { scrollToMore.current = false; formScroll.current?.scrollTo({ y: moreTop.current, animated: true }); } if (scrollWhenGrown.current) { scrollWhenGrown.current = false; formScroll.current?.scrollToEnd({ animated: true }); } }}
                    >
                        <SegmentedControl 
                            tabs={['Expense', 'Income', 'Transfer']} 
                            activeTab={type === 'expense' ? 'Expense' : (type === 'transfer' ? 'Transfer' : 'Income')} 
                            onTabChange={(t) => setType(t.toLowerCase())} 
                        />

                        {/* Huge Amount Input */}
                        <View style={{ alignItems: 'center', paddingVertical: item ? 4 : 0 }}>
                            {item ? <Text style={[Type.caption, { color: c.textTertiary, marginBottom: 4 }]}>Amount</Text> : null}
                            <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                                <Text style={[Type.displayLg, { fontSize: item ? 28 : 40, lineHeight: item ? undefined : 48, color: type === 'income' ? c.income : (type === 'transfer' ? c.textSecondary : c.text), marginRight: 4 }]}>₹</Text>
                                <TextInput 
                                    ref={amountRef}
                                    autoFocus={!item && Platform.OS === 'web'}
                                    accessibilityLabel="Amount"
                                    value={amount}
                                    onChangeText={t => setAmount(t.replace(/[^\d.]/g, '').replace(/(\..*)\./g, '$1'))}
                                    keyboardType="decimal-pad"
                                    placeholder="0"
                                    placeholderTextColor={c.textTertiary}
                                    style={[Type.displayLg, { fontSize: item ? 28 : 40, lineHeight: item ? undefined : 48, color: type === 'income' ? c.income : (type === 'transfer' ? c.textSecondary : c.text), width: item ? Math.max(44, (amount || '0').length * 18 + 14) : Math.max(56, (amount || '0').length * 23 + 16), textAlign: 'center', padding: 0, marginRight: 22 }]}
                                />
                            </View>
                        </View>

                        {/* One tap: what it was, and it's saved */}
                        {!startSplit && type === 'expense' && picks.length > 0 && (
                            <View style={{ gap: 8 }}>
                                <Text style={[Type.label, { color: c.textSecondary }]}>{parseFloat(amount) > 0 && !isSplit ? 'Tap what it was to save' : 'What was it?'}</Text>
                                <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                                    {picks.map(p => {
                                        const cat = resolveCategory(p.category, 'expense', categoryConfig);
                                        const Icon = cat.icon;
                                        const on = title === p.title;
                                        return (
                                            <Pressable key={p.title} accessibilityRole="button" accessibilityState={{ selected: on }}
                                                accessibilityLabel={parseFloat(amount) > 0 && !isSplit ? `Save ₹${amount} for ${p.title}` : p.title}
                                                onPress={() => tapPick(p)}
                                                style={{ flexDirection: 'row', alignItems: 'center', gap: 7, minHeight: 44, paddingHorizontal: 14, borderRadius: Radius.pill, borderWidth: 1, borderColor: on ? c.accentFill : c.border, backgroundColor: on ? c.accentFill : c.backgroundElement }}>
                                                <Icon size={16} color={on ? c.onAccent : tintColors(cat.tint, isDark).fg} />
                                                <Text style={{ color: on ? c.onAccent : c.text, fontSize: 15, fontWeight: '600' }}>{p.title}</Text>
                                            </Pressable>
                                        );
                                    })}
                                </View>
                            </View>
                        )}

                        {/* Title */}
                        <View style={{ gap: 8 }}>
                            <TextInput
                                accessibilityLabel="Title"
                                value={title}
                                onChangeText={(t) => {
                                    setTitle(t);
                                    // A payee you've categorised before brings its category along (and Family /
                                    // your own accounts make it a transfer)
                                    const rule = merchantRule(t);
                                    if (rule && !categoryTouched) {
                                        if (!item && rule.transfer && type === 'expense') setType('transfer');
                                        if (!item && !rule.transfer && type === 'transfer') setType('expense');
                                        setCategory(rule.category);
                                    } else if (!item && !categoryTouched && type === 'expense') {
                                        const guess = knownCategory(t);
                                        if (guess) setCategory(resolveCategory(guess, 'expense', categoryConfig).name);
                                    }
                                }}
                                placeholder={item ? 'What was this for?' : 'Name (optional)'}
                                returnKeyType="done"
                                placeholderTextColor={c.textTertiary}
                                style={{ backgroundColor: c.backgroundElement, borderWidth: 1, borderColor: c.border, color: c.text, paddingHorizontal: 14, paddingVertical: 11, borderRadius: Radius.md, fontSize: 16 }}
                            />
                        </View>

                        {item ? dateField : null}

                        {/* Category Selector */}
                        <View>
                            <Text style={[Type.label, { color: c.textSecondary, marginBottom: 8 }]}>Category</Text>
                            <CategoryPicker layout="row" kind={kindForType(type)} value={category} onChange={(v) => {
                                // Called after its category because it had no name: the name follows the category
                                if (item && title && title === resolveCategory(category, kindForType(type), categoryConfig).name) setTitle(v);
                                setCategory(v);
                                setCategoryTouched(true);
                            }} />
                            {!item && type === 'expense' && awareness && (() => { const note = awareness(category, parseFloat(amount) || 0); return note ? <Text style={[Type.caption, { color: c.textSecondary, marginTop: 8 }]}>{note}</Text> : null; })()}
                        </View>

                        {item ? paidField : null}

                        {/* More options: folded away unless one is on */}
                        {(() => {
                            const rows = [
                                { label: 'Bookmark', hint: 'Find it later with the Bookmarked filter', on: bookmarked, set: setBookmarked, show: true },
                                { label: 'Leave out of cash flow', hint: 'Still listed, but in no total or chart', on: excluded, set: setExcluded, show: type !== 'transfer' },
                                { label: 'Monthly bill', hint: 'Remind me and auto-log this', on: isRecurring, set: setIsRecurring, show: type === 'expense' },
                                { label: 'Split with friends', hint: 'Share the bill; only your part counts as spent', on: isSplit, set: setIsSplit, show: type === 'expense' },
                            ].filter(r => r.show);
                            const active = [...(item ? [] : [dayLabel(date), ...(type === 'expense' && cardLast4 ? [cardChoices.find(o => o.last4 === cardLast4)?.label || ''] : [])]), ...(note || tagInput.trim() ? ['Note'] : []), ...rows.filter(r => r.on).map(r => r.label === 'Leave out of cash flow' ? 'Left out' : r.label === 'Split with friends' ? 'Split' : r.label), ...(place ? ['Place'] : [])];
                            const showPlace = type === 'expense' && (geoSupported() || savedPlaces.length > 0 || !!place);
                            return (
                                <View onLayout={e => { moreTop.current = e.nativeEvent.layout.y; }}>
                                    <Pressable accessibilityRole="button" accessibilityState={{ expanded: moreOpen }} onPress={() => { if (item) scrollWhenGrown.current = !moreOpen; else if (!moreOpen) { Keyboard.dismiss(); scrollToMore.current = true; } setMoreOpen(!moreOpen); }}
                                        style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 6 }}>
                                        <View style={{ flex: 1 }}>
                                            <Text style={[Type.label, { color: c.textSecondary }]}>More options</Text>
                                            {!moreOpen && active.length > 0 && <Text style={[Type.caption, { color: c.accent, fontWeight: '600' }]}>{active.join(' · ')}</Text>}
                                        </View>
                                        {moreOpen ? <ChevronUp color={c.textTertiary} size={18} /> : <ChevronDown color={c.textTertiary} size={18} />}
                                    </Pressable>
                                    {moreOpen && (
                                        <View style={{ backgroundColor: c.backgroundElement, borderWidth: 1, borderColor: c.border, borderRadius: Radius.lg, padding: 16, gap: 16, marginTop: 6 }}>
                                            {item ? null : dateField}
                                            {item ? null : paidField}
                                            {rows.map(r => (
                                                <View key={r.label} style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                                                    <View style={{ flex: 1, paddingRight: 12 }}>
                                                        <Text style={[Type.body, { color: c.text, fontWeight: '600' }]}>{r.label}</Text>
                                                        <Text style={[Type.caption, { color: c.textTertiary }]}>{r.hint}</Text>
                                                    </View>
                                                    <Pressable
                                                        accessibilityRole="switch"
                                                        accessibilityLabel={r.label}
                                                        accessibilityState={{ checked: r.on }}
                                                        onPress={() => { if (r.label === 'Split with friends' && !r.on) scrollWhenGrown.current = true; r.set(!r.on); }}
                                                        style={{ width: 50, height: 30, borderRadius: 15, backgroundColor: r.on ? c.accentFill : c.backgroundMuted, padding: 2, justifyContent: 'center', alignItems: r.on ? 'flex-end' : 'flex-start' }}
                                                    >
                                                        <View style={{ width: 26, height: 26, borderRadius: 13, backgroundColor: '#FFFFFF', shadowColor: '#000', shadowOpacity: 0.15, shadowRadius: 2, shadowOffset: { width: 0, height: 1 } }} />
                                                    </Pressable>
                                                </View>
                                            ))}
                                            {type === 'expense' && isSplit && (
                                                <SplitSection total={parseFloat(amount) || 0} draft={splitDraft} onChange={setSplitDraft} recent={friends} groups={groups} groupDrafts={groupDrafts} />
                                            )}
                                            <View style={{ gap: 8 }}>
                                                <View>
                                                    <Text style={[Type.body, { color: c.text, fontWeight: '600' }]}>Note and tags</Text>
                                                    <Text style={[Type.caption, { color: c.textTertiary }]}>Searchable. Tags like #trip #work</Text>
                                                </View>
                                                <TextInput accessibilityLabel="Note" value={note} onChangeText={setNote} maxLength={200} placeholder="Add a note" placeholderTextColor={c.textTertiary}
                                                    style={{ backgroundColor: c.backgroundMuted, color: c.text, paddingHorizontal: 12, paddingVertical: 9, borderRadius: Radius.md, fontSize: 15 }} />
                                                <TextInput accessibilityLabel="Tags" value={tagInput} onChangeText={setTagInput} autoCapitalize="none" placeholder="#tags" placeholderTextColor={c.textTertiary}
                                                    style={{ backgroundColor: c.backgroundMuted, color: c.text, paddingHorizontal: 12, paddingVertical: 9, borderRadius: Radius.md, fontSize: 15 }} />
                                            </View>
                                            {(type === 'income' || type === 'deposit') && (() => {
                                                const targets = refundTargets(items, parseFloat(amount) || 0, item?.id);
                                                if (!targets.length && !refundOf) return null;
                                                return (
                                                    <View style={{ gap: 8 }}>
                                                        <View>
                                                            <Text style={[Type.body, { color: c.text, fontWeight: '600' }]}>This is a refund of</Text>
                                                            <Text style={[Type.caption, { color: c.textTertiary }]}>Pick the spend it reverses: it then counts as less spent, not as income</Text>
                                                        </View>
                                                        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
                                                            {[{ id: null as string | null, title: 'Not a refund', amount: '' as string | number }, ...targets].map(t => {
                                                                const on = (refundOf || null) === t.id;
                                                                return (
                                                                    <Pressable key={t.id || 'none'} accessibilityRole="button" accessibilityState={{ selected: on }} onPress={() => setRefundOf(t.id ?? null)}
                                                                        style={{ paddingHorizontal: 12, paddingVertical: 7, borderRadius: Radius.pill, borderWidth: 1, borderColor: on ? c.accentFill : c.border, backgroundColor: on ? c.accentFill : c.backgroundElement }}>
                                                                        <Text style={{ color: on ? c.onAccent : c.text, fontSize: 13, fontWeight: '600' }}>{t.id ? `${t.title} · ₹${t.amount}` : t.title}</Text>
                                                                    </Pressable>
                                                                );
                                                            })}
                                                        </ScrollView>
                                                    </View>
                                                );
                                            })()}
                                            {showPlace && (
                                                <View style={{ gap: 10 }}>
                                                    <View>
                                                        <Text style={[Type.body, { color: c.text, fontWeight: '600' }]}>Place</Text>
                                                        <Text style={[Type.caption, { color: c.textTertiary }]}>Where you spent it, to see spending by place</Text>
                                                    </View>
                                                    {place ? (
                                                        <View style={{ gap: 8 }}>
                                                            {showMap && <PlacesMap height={160} spots={[{ key: 'here', name: placeName.trim() || 'Here', named: true, total: Number(amount) || 0, count: 1, ids: [], lat: place.lat, lng: place.lng }]} />}
                                                            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                                                                <MapPin color={c.accent} size={18} />
                                                                <TextInput
                                                                    accessibilityLabel="Name this place"
                                                                    value={placeName}
                                                                    onChangeText={t => { setPlaceAuto(false); setPlaceName(t); }}
                                                                    maxLength={40}
                                                                    placeholder="Name this place (e.g. Office)"
                                                                    placeholderTextColor={c.textTertiary}
                                                                    style={{ flex: 1, backgroundColor: c.backgroundMuted, color: c.text, paddingHorizontal: 12, paddingVertical: 9, borderRadius: Radius.md, fontSize: 15 }}
                                                                />
                                                            </View>
                                                            <View style={{ flexDirection: 'row', gap: 16, paddingLeft: 26 }}>
                                                                <Pressable accessibilityRole="button" onPress={() => setShowMap(!showMap)} hitSlop={8}>
                                                                    <Text style={{ color: c.accent, fontWeight: '700', fontSize: 13 }}>{showMap ? 'Hide map' : 'Show map'}</Text>
                                                                </Pressable>
                                                                <Pressable accessibilityRole="button" onPress={() => { placeTouched.current = true; setPlaceAuto(false); setPlace(null); setPlaceName(''); }} hitSlop={8}>
                                                                    <Text style={{ color: c.expense, fontWeight: '700', fontSize: 13 }}>Remove place</Text>
                                                                </Pressable>
                                                            </View>
                                                        </View>
                                                    ) : (
                                                        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                                                            {geoSupported() && (
                                                                <Pressable
                                                                    accessibilityRole="button"
                                                                    disabled={placeBusy}
                                                                    onPress={() => {
                                                                        placeTouched.current = true; setPlaceAuto(false);
                                                                        setPlaceError('');
                                                                        setPlaceBusy(true);
                                                                        getPosition()
                                                                            .then(pos => { setPlace(pos); const near = nearestPlace(savedPlaces, pos); if (near) setPlaceName(near.name); })
                                                                            .catch(e => setPlaceError((e as Error).message))
                                                                            .finally(() => setPlaceBusy(false));
                                                                    }}
                                                                    style={{ flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 12, paddingVertical: 8, borderRadius: Radius.pill, backgroundColor: c.accentFill }}
                                                                >
                                                                    <MapPin color={c.onAccent} size={15} />
                                                                    <Text style={{ color: c.onAccent, fontWeight: '700', fontSize: 13 }}>{placeBusy ? 'Finding you…' : 'Use my location'}</Text>
                                                                </Pressable>
                                                            )}
                                                            {savedPlaces.slice(0, 6).map(sp => (
                                                                <Pressable key={sp.id} accessibilityRole="button" accessibilityLabel={`Place ${sp.name}`} onPress={() => { placeTouched.current = true; setPlaceAuto(false); setPlace({ lat: sp.lat, lng: sp.lng }); setPlaceName(sp.name); setPlaceError(''); }}
                                                                    style={{ paddingHorizontal: 12, paddingVertical: 8, borderRadius: Radius.pill, backgroundColor: c.backgroundMuted }}>
                                                                    <Text style={{ color: c.text, fontWeight: '600', fontSize: 13 }}>{sp.name}</Text>
                                                                </Pressable>
                                                            ))}
                                                        </View>
                                                    )}
                                                    {!!placeError && <Text accessibilityRole="alert" style={{ color: c.expense, fontSize: 13 }}>{placeError}</Text>}
                                                    {placeAuto && !!place && <Text style={[Type.caption, { color: c.textTertiary }]}>Pinned automatically from where you are now. Change or remove it anytime.</Text>}
                                                </View>
                                            )}
                                        </View>
                                    )}
                                </View>
                            );
                        })()}
                    </ScrollView>

                    {/* Actions: always visible below the form */}
                    {amountOk && (!item || !!title) && !!splitError && (
                        <Text style={[Type.caption, { color: c.expense, fontWeight: '600', textAlign: 'center', marginTop: 6 }]}>
                            {splitError}
                        </Text>
                    )}

                    <View style={{ flexDirection: 'row', gap: 12, marginTop: 10 }}>
                        {item && (
                            <Pressable onPress={handleDelete} style={{ flex: 1, backgroundColor: c.expenseSoft, padding: 14, borderRadius: Radius.md, alignItems: 'center', flexDirection: 'row', justifyContent: 'center', gap: 8 }}>
                                <Trash2 color={c.expense} size={18} />
                            </Pressable>
                        )}
                        <Pressable 
                            accessibilityRole="button"
                            onPress={() => void handleSave()}
                            style={{ flex: item ? 3 : 1, backgroundColor: canSave ? c.accentFill : c.backgroundMuted, padding: 14, borderRadius: Radius.md, alignItems: 'center' }}
                            disabled={!canSave}
                        >
                            <Text style={[Type.label, { color: canSave ? c.onAccent : c.textTertiary, fontWeight: '700', fontSize: 15 }]}>
                                {item ? 'Save changes' : amountOk ? `Add ₹${Number(amount).toLocaleString('en-IN', { minimumFractionDigits: Number(amount) % 1 ? 2 : 0, maximumFractionDigits: 2 })}` : 'Add'}
                            </Text>
                        </Pressable>
                    </View>
                </View>
            </KeyboardAvoidingView>
        </Modal>
    );
}
