import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Image, Linking, Platform, Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useTheme } from '@/lib/theme-context';
import { fontFamily } from '@/lib/theme';
import { useLanguage } from '@/lib/language-context';
import { HELP, type Block, type HelpPage } from '@/lib/help-content';

/**
 * Help — a page inside the app: a sub-menu of topics (left; a dropdown on a phone)
 * and the topic itself (right). Content lives in lib/help-en.ts / help-cs.ts,
 * screenshots in public/help/<lang>/<id>.webp. The topic is in the URL (?c=c-split-one)
 * so a topic can be linked to.
 */
const BADGE = '#c2410c'; // same orange as the numbered markers painted into the screenshots
const NARROW = 820;

/** **bold** → bold Text runs */
function Rich({ text, style }: { text: string; style: object }) {
  const { tokens } = useTheme();
  return (
    <Text style={style}>
      {text.split('**').map((s, i) => (i % 2 ? <Text key={i} style={{ fontFamily: fontFamily.bold, color: tokens.text }}>{s}</Text> : s))}
    </Text>
  );
}

function Shot({ lang, id, alt }: { lang: string; id: string; alt: string }) {
  const { tokens } = useTheme();
  const [ratio, setRatio] = useState(1.6);
  const uri = `/help/${lang}/${id}.webp`;
  return (
    <Pressable onPress={() => (Platform.OS === 'web' ? window.open(uri, '_blank') : Linking.openURL(uri))} accessibilityLabel={alt}>
      <Image
        source={{ uri }}
        accessibilityLabel={alt}
        onLoad={(e) => { const s = e.nativeEvent.source; if (s?.width && s?.height) setRatio(s.width / s.height); }}
        style={{ width: '100%', aspectRatio: ratio, borderRadius: 12, borderWidth: 1, borderColor: tokens.border, backgroundColor: tokens.card }}
        resizeMode="contain"
      />
    </Pressable>
  );
}

function BlockView({ b, lang, ui }: { b: Block; lang: string; ui: { tip: string; example: string } }) {
  const { tokens } = useTheme();
  const body = { color: tokens.textMuted, fontFamily: fontFamily.regular, fontSize: 15, lineHeight: 23 };
  switch (b.t) {
    case 'p':
      return <Rich text={b.x} style={body} />;
    case 'h':
      return <Text style={{ color: tokens.text, fontFamily: fontFamily.extrabold, fontSize: 18, marginTop: 8 }}>{b.x}</Text>;
    case 'list':
      return (
        <View style={{ gap: 6 }}>
          {b.x.map((s, i) => (
            <View key={i} style={styles.row}>
              <Text style={[body, { width: 14 }]}>•</Text>
              <View style={{ flex: 1 }}><Rich text={s} style={body} /></View>
            </View>
          ))}
        </View>
      );
    case 'steps':
      return (
        <View style={{ gap: 8 }}>
          {b.x.map((s, i) => (
            <View key={i} style={styles.row}>
              <View style={[styles.num, { backgroundColor: tokens.accent }]}><Text style={{ color: tokens.accentText, fontFamily: fontFamily.extrabold, fontSize: 12 }}>{i + 1}</Text></View>
              <View style={{ flex: 1 }}><Rich text={s} style={body} /></View>
            </View>
          ))}
        </View>
      );
    case 'img':
      return <Shot lang={lang} id={b.id} alt={b.alt} />;
    case 'legend':
      return (
        <View style={{ gap: 6, paddingLeft: 2 }}>
          {b.x.map((s, i) => (
            <View key={i} style={styles.row}>
              <View style={[styles.num, { backgroundColor: BADGE }]}><Text style={{ color: '#fff', fontFamily: fontFamily.extrabold, fontSize: 12 }}>{i + 1}</Text></View>
              <View style={{ flex: 1 }}><Rich text={s} style={body} /></View>
            </View>
          ))}
        </View>
      );
    case 'tip':
    case 'ex': {
      const isTip = b.t === 'tip';
      return (
        <View style={[styles.note, { backgroundColor: isTip ? tokens.greenBg : tokens.card, borderLeftColor: isTip ? tokens.greenFg : tokens.accent }]}>
          <Text style={{ color: isTip ? tokens.greenFg : tokens.accent, fontFamily: fontFamily.extrabold, fontSize: 13, marginBottom: 2 }}>{isTip ? ui.tip : ui.example}</Text>
          <Rich text={b.x} style={{ ...body, color: tokens.text }} />
        </View>
      );
    }
  }
}

export default function Help() {
  const { tokens } = useTheme();
  const { language } = useLanguage();
  const router = useRouter();
  const { width } = useWindowDimensions();
  const narrow = width < NARROW;
  const doc = HELP[language];
  const { c } = useLocalSearchParams<{ c?: string }>();
  const index = Math.max(0, doc.pages.findIndex((p) => p.id === c));
  const page = doc.pages[index];
  const [open, setOpen] = useState(false); // phone: topic list expanded
  const scroller = useRef<ScrollView>(null);

  useEffect(() => {
    setOpen(false);
    scroller.current?.scrollTo({ y: 0, animated: false });
  }, [page.id]);

  const go = (id: string) => router.setParams({ c: id });

  // sidebar: pages in order, grouped by heading; pages with a `parent` are indented under it
  const groups = useMemo(() => {
    const out: { name: string; pages: HelpPage[] }[] = [];
    for (const p of doc.pages) {
      let g = out.find((x) => x.name === p.group);
      if (!g) out.push((g = { name: p.group, pages: [] }));
      g.pages.push(p);
    }
    return out;
  }, [doc]);

  const menu: ReactNode = (
    <View style={{ gap: 14 }}>
      {groups.map((g) => (
        <View key={g.name} style={{ gap: 2 }}>
          <Text style={{ color: tokens.textMuted, fontFamily: fontFamily.extrabold, fontSize: 12, marginBottom: 4 }}>{g.name}</Text>
          {g.pages.map((p) => {
            const active = p.id === page.id;
            return (
              <Pressable key={p.id} onPress={() => go(p.id)} style={[styles.item, { paddingLeft: p.parent ? 24 : 10, backgroundColor: active ? tokens.accent : 'transparent' }]}>
                <Text style={{ color: active ? tokens.accentText : tokens.text, fontFamily: active ? fontFamily.bold : fontFamily.semibold, fontSize: 13.5 }}>{p.title}</Text>
              </Pressable>
            );
          })}
        </View>
      ))}
    </View>
  );

  const prev = doc.pages[index - 1];
  const next = doc.pages[index + 1];

  return (
    <ScrollView ref={scroller} style={{ flex: 1 }} contentContainerStyle={[styles.wrap, { flexDirection: narrow ? 'column' : 'row' }]}>
      {narrow ? (
        <View style={{ marginBottom: 16 }}>
          <Pressable onPress={() => setOpen((v) => !v)} style={[styles.select, { backgroundColor: tokens.card, borderColor: tokens.border }]} accessibilityLabel={doc.ui.menu}>
            <Text style={{ color: tokens.text, fontFamily: fontFamily.bold, fontSize: 14, flex: 1 }}>{page.title}</Text>
            <Text style={{ color: tokens.textMuted, fontFamily: fontFamily.bold }}>{open ? '▲' : '▼'}</Text>
          </Pressable>
          {open && <View style={[styles.panel, { backgroundColor: tokens.card, borderColor: tokens.border }]}>{menu}</View>}
        </View>
      ) : (
        <View style={{ width: 230, paddingRight: 24 }}>{menu}</View>
      )}

      <View style={{ flex: 1, minWidth: 0, maxWidth: 780, gap: 16 }}>
        <Text style={{ color: tokens.text, fontFamily: fontFamily.extrabold, fontSize: 28 }}>{page.title}</Text>
        <Text style={{ color: tokens.textMuted, fontFamily: fontFamily.medium, fontSize: 16, lineHeight: 24 }}>{page.lead}</Text>
        {page.blocks.map((b, i) => <BlockView key={i} b={b} lang={language} ui={doc.ui} />)}

        <View style={[styles.pager, { borderTopColor: tokens.border }]}>
          {prev ? (
            <Pressable onPress={() => go(prev.id)} style={{ flex: 1 }}>
              <Text style={{ color: tokens.textMuted, fontFamily: fontFamily.semibold, fontSize: 12 }}>{doc.ui.prev}</Text>
              <Text style={{ color: tokens.accent, fontFamily: fontFamily.bold, fontSize: 14 }}>{prev.title}</Text>
            </Pressable>
          ) : <View style={{ flex: 1 }} />}
          {next && (
            <Pressable onPress={() => go(next.id)} style={{ flex: 1, alignItems: 'flex-end' }}>
              <Text style={{ color: tokens.textMuted, fontFamily: fontFamily.semibold, fontSize: 12 }}>{doc.ui.next}</Text>
              <Text style={{ color: tokens.accent, fontFamily: fontFamily.bold, fontSize: 14 }}>{next.title}</Text>
            </Pressable>
          )}
        </View>
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  wrap: { alignItems: 'flex-start', paddingBottom: 48, width: '100%' },
  row: { flexDirection: 'row', gap: 8, alignItems: 'flex-start' },
  num: { width: 22, height: 22, borderRadius: 11, alignItems: 'center', justifyContent: 'center', marginTop: 1 },
  item: { paddingVertical: 7, paddingRight: 10, borderRadius: 9 },
  note: { borderLeftWidth: 4, borderRadius: 10, padding: 12 },
  select: { flexDirection: 'row', alignItems: 'center', borderWidth: 1, borderRadius: 12, paddingHorizontal: 14, paddingVertical: 12 },
  panel: { borderWidth: 1, borderRadius: 12, padding: 12, marginTop: 6 },
  pager: { flexDirection: 'row', borderTopWidth: 1, paddingTop: 16, marginTop: 12, gap: 12 },
});
