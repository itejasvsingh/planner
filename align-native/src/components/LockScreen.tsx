import React, { useState, useEffect, useRef, useCallback } from 'react';
import { View, TouchableOpacity, Animated, StyleSheet } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { Text } from '@/components/ui/text';
import {
    checkBiometricAvailability,
    promptBiometric,
    hasPinSet,
    savePin,
    verifyPin,
    matchesOldPin,
    pinWait,
    PIN_LENGTH_KEY,
    setSecurityEnabled,
    BiometricAvailability,
} from '../lib/auth';
import { getItem } from '../lib/storage';
import { Check, Fingerprint, ScanFace } from 'lucide-react-native';
import { Colors } from '@/constants/theme';

const C = Colors.dark;

export type AuthStage = 'choose-length' | 'locked' | 'set-pin' | 'confirm-pin' | 'forgot-pin' | 'unlocked';

interface LockScreenProps {
    onUnlock: () => void;
    onCancel?: () => void;
    initialStage?: AuthStage;
    /** Forgot the PIN: signs out, so getting back in needs the account's email. */
    onForgot?: () => Promise<void>;
}

/** null: set before the length was saved, so it could be either. */
async function getSavedPinLength(): Promise<4 | 6 | null> {
    const v = await getItem(PIN_LENGTH_KEY);
    return v === '6' ? 6 : v === '4' ? 4 : null;
}

function PinDots({ filled, total, shakeAnim }: { filled: number; total: number; shakeAnim: Animated.Value }) {
    return (
        <Animated.View style={[styles.dotsContainer, { transform: [{ translateX: shakeAnim }], gap: total === 6 ? 10 : 14 }]}>
            {Array.from({ length: total }).map((_, i) => (
                <View
                    key={i}
                    style={[
                        styles.dot,
                        {
                            width: total === 6 ? 12 : 14,
                            height: total === 6 ? 12 : 14,
                            backgroundColor: i < filled ? C.accentFill : 'transparent',
                            borderColor: i < filled ? C.accentFill : C.textTertiary,
                        }
                    ]}
                />
            ))}
        </Animated.View>
    );
}

const NUMPAD = ['1', '2', '3', '4', '5', '6', '7', '8', '9', null, '0', 'del'];

function NumPad({ onPress }: { onPress: (key: string) => void }) {
    return (
        <View style={styles.numpadContainer}>
            {NUMPAD.map((key, i) => {
                if (key === null) return <View key={i} style={styles.numpadButtonPlaceholder} />;
                return (
                    <TouchableOpacity
                        key={i}
                        onPress={() => onPress(key)}
                        style={[
                            styles.numpadButton,
                            key === 'del' ? styles.numpadButtonDel : styles.numpadButtonNormal
                        ]}
                    >
                        <Text style={[styles.numpadButtonText, key === 'del' && { fontSize: 20 }]}>
                            {key === 'del' ? '⌫' : key}
                        </Text>
                    </TouchableOpacity>
                );
            })}
        </View>
    );
}

function PinLengthChooser({ onChoose, onSkip }: { onChoose: (len: 4 | 6) => void; onSkip?: () => void }) {
    return (
        <View style={{ width: '100%', maxWidth: 300, gap: 16 }}>
            {([4, 6] as const).map(len => (
                <TouchableOpacity
                    key={len}
                    onPress={() => onChoose(len)}
                    style={styles.lengthBtn}
                >
                    <View style={{ flexDirection: 'row', gap: 8, marginBottom: 8 }}>
                        {Array.from({ length: len }).map((_, i) => (
                            <View key={i} style={styles.lengthDot} />
                        ))}
                    </View>
                    <Text style={styles.lengthTitle}>{len}-Digit PIN</Text>
                    <Text style={styles.lengthSub}>{len === 4 ? 'Simpler & faster' : 'More secure'}</Text>
                </TouchableOpacity>
            ))}

            {onSkip && (
                <TouchableOpacity onPress={onSkip} style={{ alignItems: 'center', marginTop: 12 }}>
                    <Text style={{ color: C.textSecondary, fontSize: 14, fontWeight: '600', textDecorationLine: 'underline' }}>
                        Skip (No App Lock)
                    </Text>
                </TouchableOpacity>
            )}
        </View>
    );
}

export default function LockScreen({
    onUnlock,
    onCancel,
    initialStage = 'locked',
    onForgot,
}: LockScreenProps) {
    const [stage, setStage] = useState<AuthStage>(initialStage === 'set-pin' ? 'choose-length' : initialStage);
    const [pinLength, setPinLength] = useState<4 | 6>(4);
    const [pin, setPin] = useState('');
    const [firstPin, setFirstPin] = useState('');
    const [message, setMessage] = useState('');
    const [wrongCount, setWrongCount] = useState(0);
    const [biometryType, setBiometryType] = useState<BiometricAvailability>('none');
    const [biometricTried, setBiometricTried] = useState(false);
    const [lengthKnown, setLengthKnown] = useState(true);
    const [leaving, setLeaving] = useState(false);
    const shakeAnim = useRef(new Animated.Value(0)).current;

    useEffect(() => {
        if (initialStage === 'locked') getSavedPinLength().then(len => { setPinLength(len ?? 6); setLengthKnown(len !== null); });
        checkBiometricAvailability().then(setBiometryType);
    }, [initialStage]);

    useEffect(() => {
        if (stage !== 'locked' || biometricTried || biometryType === 'none') return;
        hasPinSet().then(isSet => {
            if (!isSet) return;
            setBiometricTried(true);
            promptBiometric('Unlock Align').then(success => {
                if (success) onUnlock();
            });
        });
    }, [stage, biometryType, biometricTried, onUnlock]);

    const doShake = useCallback((msg: string) => {
        setMessage(msg);
        shakeAnim.setValue(0);
        Animated.sequence([
            Animated.timing(shakeAnim, { toValue: -10, duration: 50, useNativeDriver: true }),
            Animated.timing(shakeAnim, { toValue: 10, duration: 50, useNativeDriver: true }),
            Animated.timing(shakeAnim, { toValue: -10, duration: 50, useNativeDriver: true }),
            Animated.timing(shakeAnim, { toValue: 10, duration: 50, useNativeDriver: true }),
            Animated.timing(shakeAnim, { toValue: 0, duration: 50, useNativeDriver: true })
        ]).start();
    }, [shakeAnim]);

    const handleNumPress = useCallback(async (key: string) => {
        if (key === 'del') {
            setPin(p => p.slice(0, -1));
            return;
        }

        const next = pin + key;
        if (next.length > pinLength) return;
        setPin(next);
        setMessage('');

        // Length not saved (an older lock): four digits may already be the whole PIN
        if (stage === 'locked' && !lengthKnown && next.length === 4 && await matchesOldPin(next)) {
            onUnlock();
            return;
        }
        if (next.length < pinLength) return;

        if (stage === 'locked') {
            const ok = await verifyPin(next);
            if (ok) {
                setWrongCount(0);
                onUnlock();
            } else {
                setPin('');
                const newWrong = wrongCount + 1;
                setWrongCount(newWrong);
                const wait = await pinWait();
                doShake(wait > 0 ? `Too many tries. Wait ${wait < 60 ? `${wait} seconds` : `${Math.ceil(wait / 60)} min`}.` : 'Wrong PIN');
            }
        } else if (stage === 'set-pin') {
            setFirstPin(next);
            setPin('');
            setStage('confirm-pin');
            setMessage('Re-enter your PIN to confirm');
        } else if (stage === 'confirm-pin') {
            if (next === firstPin) {
                await savePin(next);
                onUnlock();
            } else {
                setPin('');
                doShake("PINs don't match. Try again.");
                setStage('set-pin');
                setFirstPin('');
            }
        }
    }, [pin, pinLength, lengthKnown, stage, wrongCount, firstPin, doShake, onUnlock]);

    const stageTitle = 
        stage === 'choose-length' ? 'Choose PIN Length' : 
        stage === 'set-pin' ? 'Create PIN' : 
        stage === 'forgot-pin' ? 'Forgot your PIN?' :
        'Unlock';

    return (
        <View style={styles.container}>
            {/* Always dark, whatever the theme */}
            <StatusBar style="light" />
            {onCancel && stage !== 'locked' && (
                <TouchableOpacity onPress={onCancel} style={styles.cancelBtnTop}>
                    <Text style={{ color: C.text, fontSize: 14, fontWeight: '700' }}>← Back</Text>
                </TouchableOpacity>
            )}

            <View style={styles.header}>
                <View style={styles.logo}>
                    <Check size={30} color={C.onAccent} strokeWidth={3.5} />
                </View>
                <Text style={styles.title}>{stageTitle}</Text>
                <Text style={[styles.subtitle, { color: message && !message.includes('confirm') && !message.includes('cleared') ? C.expense : C.textSecondary }]}>
                    {message || (stage === 'forgot-pin' ? 'Sign in with your email again to get back in' : 'Enter your PIN')}
                </Text>
            </View>

            {stage === 'choose-length' && (
                <PinLengthChooser 
                    onChoose={(len) => {
                        setSecurityEnabled(true);
                        setPinLength(len);
                        setStage('set-pin');
                        setMessage('');
                    }}
                    onSkip={() => {
                        setSecurityEnabled(false);
                        onUnlock();
                    }}
                />
            )}

            {stage === 'forgot-pin' && (
                <View style={{ width: '100%', maxWidth: 300, alignItems: 'center' }}>
                    <Text style={{ color: C.textSecondary, fontSize: 14, lineHeight: 21, textAlign: 'center', marginBottom: 20 }}>
                        Align signs you out on this phone and removes the lock. Your data is safe: sign in with your email, then set a new PIN.
                    </Text>
                    <TouchableOpacity accessibilityRole="button" disabled={leaving} onPress={() => { setLeaving(true); void onForgot?.().finally(() => setLeaving(false)); }} style={styles.verifyBtn}>
                        <Text style={{ color: C.onAccent, fontSize: 15, fontWeight: '800' }}>{leaving ? 'Signing out…' : 'Sign out'}</Text>
                    </TouchableOpacity>
                    <TouchableOpacity accessibilityRole="button" onPress={() => { setStage('locked'); setMessage(''); }} style={{ marginTop: 12, padding: 8 }}>
                        <Text style={{ color: C.textTertiary, fontSize: 13 }}>Cancel</Text>
                    </TouchableOpacity>
                </View>
            )}

            {(stage === 'locked' || stage === 'set-pin' || stage === 'confirm-pin') && (
                <View style={styles.pinArea}>
                    <View style={styles.dotsWrapper}>
                        <PinDots filled={pin.length} total={pinLength} shakeAnim={shakeAnim} />
                    </View>
                    <NumPad onPress={handleNumPress} />
                </View>
            )}

            {stage === 'locked' && biometryType !== 'none' && (
                <TouchableOpacity onPress={() => promptBiometric('Unlock Align').then(ok => { if (ok) onUnlock(); })} style={styles.biometricButton}>
                    {biometryType === 'face' ? <ScanFace color={C.textSecondary} size={20} /> : <Fingerprint color={C.textSecondary} size={20} />}
                    <Text style={styles.biometricText}>Use {biometryType === 'face' ? 'Face ID' : 'Fingerprint'}</Text>
                </TouchableOpacity>
            )}

            {stage === 'locked' && !!onForgot && wrongCount >= 1 && (
                <TouchableOpacity onPress={() => { setStage('forgot-pin'); setPin(''); setMessage(''); }} style={{ marginTop: 24, padding: 8 }}>
                    <Text style={{ color: C.textTertiary, fontSize: 13 }}>Forgot PIN?</Text>
                </TouchableOpacity>
            )}

            {stage === 'set-pin' && (
                <TouchableOpacity onPress={() => { setStage('choose-length'); setPin(''); setMessage(''); }} style={{ marginTop: 24, padding: 8 }}>
                    <Text style={{ color: C.textTertiary, fontSize: 13 }}>← Change PIN length</Text>
                </TouchableOpacity>
            )}

            {stage === 'confirm-pin' && (
                <TouchableOpacity onPress={() => { setStage('set-pin'); setFirstPin(''); setPin(''); setMessage(''); }} style={{ marginTop: 24, padding: 8 }}>
                    <Text style={{ color: C.textSecondary, fontSize: 13 }}>← Back to enter PIN</Text>
                </TouchableOpacity>
            )}
        </View>
    );
}

const styles = StyleSheet.create({
    container: {
        flex: 1,
        backgroundColor: C.background,
        alignItems: 'center',
        justifyContent: 'center',
        padding: 24,
    },
    cancelBtnTop: {
        position: 'absolute',
        top: 60,
        left: 20,
        backgroundColor: C.backgroundElement,
        borderWidth: 1,
        borderColor: C.border,
        borderRadius: 12,
        paddingVertical: 8,
        paddingHorizontal: 14,
        zIndex: 20,
    },
    header: {
        alignItems: 'center',
        marginBottom: 32,
    },
    logo: {
        width: 64,
        height: 64,
        backgroundColor: C.accentFill,
        borderRadius: 18,
        alignItems: 'center',
        justifyContent: 'center',
        marginBottom: 16,
    },
    logoText: {
        color: C.onAccent,
        fontSize: 32,
    },
    title: {
        color: C.text,
        fontSize: 24,
        fontWeight: '800',
        letterSpacing: -0.5,
        marginBottom: 8,
    },
    subtitle: {
        color: C.textSecondary,
        fontSize: 14,
        textAlign: 'center',
        minHeight: 24,
    },
    lengthBtn: {
        width: '100%',
        paddingVertical: 18,
        paddingHorizontal: 24,
        borderRadius: 18,
        borderWidth: 1.5,
        borderColor: C.border,
        backgroundColor: C.backgroundElement,
        alignItems: 'center',
    },
    lengthDot: {
        width: 10,
        height: 10,
        borderRadius: 5,
        borderWidth: 2,
        borderColor: C.textTertiary,
    },
    lengthTitle: {
        color: C.text,
        fontSize: 16,
        fontWeight: '700',
        marginBottom: 4,
    },
    lengthSub: {
        color: C.textTertiary,
        fontSize: 12,
        fontWeight: '500',
    },
    verifyBtn: {
        width: '100%',
        padding: 14,
        borderRadius: 14,
        backgroundColor: C.accentFill,
        alignItems: 'center',
    },
    pinArea: {
        alignItems: 'center',
    },
    dotsWrapper: {
        marginBottom: 48,
    },
    dotsContainer: {
        flexDirection: 'row',
        justifyContent: 'center',
    },
    dot: {
        borderRadius: 14,
        borderWidth: 2,
    },
    numpadContainer: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        width: 260,
        justifyContent: 'center',
        gap: 12,
    },
    numpadButtonPlaceholder: {
        width: 70,
        height: 70,
    },
    numpadButton: {
        width: 70,
        height: 70,
        borderRadius: 35,
        alignItems: 'center',
        justifyContent: 'center',
    },
    numpadButtonNormal: {
        backgroundColor: C.backgroundMuted,
    },
    numpadButtonDel: {
        backgroundColor: C.backgroundElement,
    },
    numpadButtonText: {
        color: C.text,
        fontSize: 28,
        fontWeight: '600',
    },
    biometricButton: {
        marginTop: 32,
        flexDirection: 'row',
        alignItems: 'center',
        backgroundColor: C.backgroundMuted,
        paddingHorizontal: 16,
        paddingVertical: 12,
        borderRadius: 12,
    },
    biometricText: {
        color: C.textSecondary,
        marginLeft: 8,
        fontWeight: '600',
    },
});
