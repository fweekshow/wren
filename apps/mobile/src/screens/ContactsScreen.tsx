// Sign-in step. iOS shows its contacts sheet only once per install, so the
// button depends on what iOS already knows: Apple's sheet when it hasn't
// asked yet, Apple's picker when access is limited (iOS 18), Settings when
// denied. Not now skips it. Granted contacts are sent up so Send can use them.

import React, { useState } from 'react';
import { Linking, StyleSheet, Text, View } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import { SafeAreaView } from 'react-native-safe-area-context';
import { color, layout, spacing, type } from '../theme';
import { TopBar } from '../components/HeaderBack';
import { Button } from '../components/Button';
import { PinnedAction } from '../components/PinnedAction';
import { copy } from '../copy';
import {
  addContactsAccess,
  type ContactsAccess,
  loadContacts,
  readContactsAccess,
  requestContactsPermission,
} from '../contacts';
import { getSession } from '../auth';
import { importContacts } from '../api';

type Props = {
  /** What iOS already decided. 'all' never reaches this screen. */
  access: Exclude<ContactsAccess, 'all'>;
  onDone: () => void;
  onSkip: () => void;
};

export function ContactsScreen({ access, onDone, onSkip }: Props) {
  const [busy, setBusy] = useState(false);

  const onContinue = async () => {
    if (busy) return;
    if (access === 'denied') {
      // iOS won't ask again; only Settings can turn Contacts back on.
      void Linking.openSettings();
      return;
    }
    setBusy(true);
    try {
      if (access === 'limited') {
        await addContactsAccess().catch(() => undefined);
        void syncContacts();
      } else {
        const res = await requestContactsPermission();
        if (readContactsAccess(res) === 'all' || readContactsAccess(res) === 'limited') void syncContacts();
      }
    } finally {
      setBusy(false);
      onDone();
    }
  };

  const body =
    access === 'limited' ? copy.contactsLimitedBody : access === 'denied' ? copy.contactsDeniedBody : copy.contactsBody;
  const button =
    access === 'limited' ? copy.contactsLimitedButton : access === 'denied' ? copy.contactsSettings : copy.contactsButton;

  return (
    <SafeAreaView style={styles.safe} edges={['top']}>
      <TopBar />
      <View style={styles.stage}>
        <Text style={styles.title}>{copy.contactsTitle}</Text>
        <Text style={styles.body}>{body}</Text>
        <Text style={styles.trust}>{copy.contactsTrust}</Text>
      </View>
      <PinnedAction>
        <Button loading={busy} onPress={() => void onContinue()}>
          {button}
        </Button>
        <View style={styles.gap} />
        <Button variant="ghost" onPress={onSkip}>
          {copy.contactsSkip}
        </Button>
      </PinnedAction>
    </SafeAreaView>
  );
}

const SYNCED_AT = 'wren.contacts.syncedAt';
const SYNC_EVERY_MS = 24 * 60 * 60 * 1000;

/** The quiet launch-time sync: at most once a day, and right after sign-in. */
export async function syncContactsIfDue(): Promise<void> {
  const last = Number((await SecureStore.getItemAsync(SYNCED_AT).catch(() => null)) ?? 0);
  if (Date.now() - last < SYNC_EVERY_MS) return;
  await syncContacts();
}

/** Sends the phone's contacts to Wren. */
export async function syncContacts(): Promise<void> {
  void SecureStore.setItemAsync(SYNCED_AT, String(Date.now())).catch(() => undefined);
  try {
    const people = await loadContacts();
    const uploads = people
      .flatMap((p) => p.phones.map((ph) => ({ name: p.firstName, phone: ph.e164 ?? '' })))
      .filter((u) => !!u.phone);
    if (uploads.length) await uploadWhenSignedIn(uploads);
  } catch {
    // Send still reads the phone's own contacts.
  }
}

async function uploadWhenSignedIn(
  uploads: { name: string; phone: string }[],
): Promise<void> {
  for (let i = 0; i < 8; i++) {
    const session = await getSession();
    if (session) {
      try {
        await importContacts(uploads);
      } catch {
        // Send still reads the phone's own contacts.
      }
      return;
    }
    await new Promise((r) => setTimeout(r, 300));
  }
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: color.canvas },
  stage: {
    flex: 1,
    paddingHorizontal: spacing.screenPad,
    paddingTop: layout.titleGap,
  },
  title: { ...type.headline, color: color.ink },
  body: {
    ...type.bodyRegular,
    color: color.textSecondary,
    marginTop: 14,
  },
  trust: { ...type.label, color: color.ink, marginTop: 20 },
  gap: { height: 10 },
});
