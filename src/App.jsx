import React, { useEffect, useState, useRef } from "react";
import { createClient } from "@supabase/supabase-js";
import "./styles.css";

// ENV variables (Vite)
const SUPABASE_URL = import.meta.env.VITE_SUPABASE_URL;
const SUPABASE_ANON_KEY = import.meta.env.VITE_SUPABASE_ANON_KEY;
const YANDEX_API_KEY = import.meta.env.VITE_YANDEX_API_KEY;
const IMG_BUCKET = "travel_images"; // bucket name in Supabase Storage

const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

export default function App() {
  const [user, setUser] = useState(null);
  const [entries, setEntries] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  // UI state
  const [selectedLat, setSelectedLat] = useState("");
  const [selectedLon, setSelectedLon] = useState("");
  const [query, setQuery] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("Все");
  const [categories, setCategories] = useState([
    "Другое",
    "Город",
    "Природа",
    "Кафе",
  ]);
  const [dark, setDark] = useState(
    () => localStorage.getItem("theme") === "dark"
  );

  // auth init
  useEffect(() => {
    const init = async () => {
      const { data } = await supabase.auth.getSession();
      setUser(data.session?.user ?? null);
    };
    init();

    const { data: sub } = supabase.auth.onAuthStateChange((_event, session) => {
      setUser(session?.user ?? null);
    });

    return () => sub?.subscription?.unsubscribe?.();
  }, []);

  // fetch entries when user changes
  useEffect(() => {
    if (!user) {
      setEntries([]);
      setLoading(false);
      return;
    }
    fetchEntries();

    // realtime subscription for current user
    const ch = supabase
      .channel(`public:travel_entries_user_${user.id}`)
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "travel_entries",
          filter: `user_id=eq.${user.id}`,
        },
        () => fetchEntries()
      )
      .subscribe();

    return () => supabase.removeChannel(ch);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user]);

  // theme
  useEffect(() => {
    document.documentElement.dataset.theme = dark ? "dark" : "light";
    localStorage.setItem("theme", dark ? "dark" : "light");
  }, [dark]);

  async function fetchEntries() {
    setLoading(true);
    try {
      const { data, error } = await supabase
        .from("travel_entries")
        .select("*, entry_images(*)")
        .eq("user_id", user.id)
        .order("created_at", { ascending: false });
      if (error) {
        setError(error.message);
        setEntries([]);
      } else {
        // for each entry, fetch signed URLs for images if any
        const withUrls = await Promise.all(
          (data || []).map(async (e) => {
            if (!e.entry_images || e.entry_images.length === 0)
              return { ...e, imagesUrl: [] };
            const imagesUrl = await Promise.all(
              e.entry_images.map(async (img) => {
                // create signed url valid for 300 seconds
                try {
                  const { data: signed, error: sErr } = await supabase.storage
                    .from(IMG_BUCKET)
                    .createSignedUrl(img.file_url, 300);
                  if (sErr) return null;
                  return { ...img, url: signed.signedUrl };
                } catch {
                  return null;
                }
              })
            );
            return { ...e, imagesUrl: imagesUrl.filter(Boolean) };
          })
        );
        setEntries(withUrls);
      }
    } catch (err) {
      setError(String(err));
    } finally {
      setLoading(false);
    }
  }

  // AUTH helpers
  async function signInWithEmail(email) {
    setError(null);
    const { error } = await supabase.auth.signInWithOtp({ email });
    if (error) setError(error.message);
    else setError(`Письмо отправлено на ${email}`);
  }
  async function signOut() {
    await supabase.auth.signOut();
    setUser(null);
    setEntries([]);
  }

  // CRUD
  async function addEntry(entry) {
    if (!user) return setError("Войдите, чтобы добавить запись");
    const payload = { ...entry, user_id: user.id };
    const { data, error } = await supabase
      .from("travel_entries")
      .insert([payload])
      .select()
      .single();
    if (error) {
      setError(error.message);
      return null;
    }
    setEntries((prev) => [data, ...prev]);
    return data;
  }

  async function updateEntry(id, fields) {
    if (!user) return setError("Войдите, чтобы редактировать");
    const { data, error } = await supabase
      .from("travel_entries")
      .update({ ...fields, updated_at: new Date().toISOString() })
      .eq("id", id)
      .eq("user_id", user.id)
      .select()
      .single();
    if (error) {
      setError(error.message);
      return null;
    }
    setEntries((prev) =>
      prev.map((e) => (e.id === id ? { ...e, ...data } : e))
    );
    return data;
  }

  async function deleteEntry(id) {
    if (!user) return setError("Войдите, чтобы удалить");
    const { error } = await supabase
      .from("travel_entries")
      .delete()
      .eq("id", id)
      .eq("user_id", user.id);
    if (error) {
      setError(error.message);
      return;
    }
    setEntries((prev) => prev.filter((e) => e.id !== id));
  }

  // images upload: file input -> storage -> entry_images table
  async function uploadImage(file, entryId) {
    if (!user) return setError("Войдите, чтобы загрузить фото");
    const ext = file.name.split(".").pop();
    const filename = `${entryId}/${Date.now()}.${ext}`;
    try {
      const { data: uploadData, error: upErr } = await supabase.storage
        .from(IMG_BUCKET)
        .upload(`${user.id}/${filename}`, file, {
          cacheControl: "3600",
          upsert: false,
        });
      if (upErr) throw upErr;

      // insert metadata
      const { data: meta, error: metaErr } = await supabase
        .from("entry_images")
        .insert([
          {
            entry_id: entryId,
            user_id: user.id,
            file_url: `${user.id}/${filename}`,
          },
        ])
        .select()
        .single();
      if (metaErr) throw metaErr;

      // get signed url for preview
      const { data: signed, error: sErr } = await supabase.storage
        .from(IMG_BUCKET)
        .createSignedUrl(`${user.id}/${filename}`, 300);
      const imageObj = { ...meta, url: signed?.signedUrl || null };

      // attach to entries state
      setEntries((prev) =>
        prev.map((e) =>
          e.id === entryId
            ? { ...e, imagesUrl: [...(e.imagesUrl || []), imageObj] }
            : e
        )
      );
      return imageObj;
    } catch (err) {
      setError(err.message || String(err));
      return null;
    }
  }

  // remove image (from entry_images and storage)
  async function removeImage(image) {
    if (!user) return setError("Войдите, чтобы удалить фото");
    try {
      // delete metadata
      const { error: delMetaErr } = await supabase
        .from("entry_images")
        .delete()
        .eq("id", image.id)
        .eq("user_id", user.id);
      if (delMetaErr) throw delMetaErr;
      // remove from storage
      const { error: delStorageErr } = await supabase.storage
        .from(IMG_BUCKET)
        .remove([image.file_url]);
      if (delStorageErr) throw delStorageErr;
      // update state
      setEntries((prev) =>
        prev.map((e) => ({
          ...e,
          imagesUrl: (e.imagesUrl || []).filter((i) => i.id !== image.id),
        }))
      );
    } catch (err) {
      setError(err.message || String(err));
    }
  }

  // helpers: filter & search
  const filtered = entries.filter((e) => {
    if (!e) return false;
    const q = query.trim().toLowerCase();
    if (
      categoryFilter &&
      categoryFilter !== "Все" &&
      e.category !== categoryFilter
    )
      return false;
    if (!q) return true;
    return (
      (e.title || "").toLowerCase().includes(q) ||
      (e.notes || "").toLowerCase().includes(q)
    );
  });

  return (
    <div className="app-root">
      <Header user={user} onSignOut={signOut} dark={dark} setDark={setDark} />
      <main className="main-grid">
        <section className="left-panel">
          {!user && (
            <div className="auth-card">
              <h2>Войдите, чтобы управлять записями</h2>
              <AuthForm onSignIn={signInWithEmail} />
              {error && (
                <div className="error" style={{ marginTop: 8 }}>
                  {error}
                </div>
              )}
            </div>
          )}

          {user && (
            <>
              <EntryForm
                onAdd={addEntry}
                selectedLat={selectedLat}
                selectedLon={selectedLon}
                setSelectedLat={setSelectedLat}
                setSelectedLon={setSelectedLon}
                categories={categories}
                setCategories={setCategories}
                uploadImage={uploadImage}
              />

              <div
                style={{
                  marginTop: 16,
                  display: "flex",
                  gap: 8,
                  alignItems: "center",
                }}
              >
                <input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Поиск по заголовку или заметкам"
                  style={{
                    flex: 1,
                    padding: 10,
                    borderRadius: 8,
                    border: "1px solid #e6e6ee",
                  }}
                />
                <select
                  value={categoryFilter}
                  onChange={(e) => setCategoryFilter(e.target.value)}
                  style={{ padding: 10, borderRadius: 8 }}
                >
                  <option>Все</option>
                  {categories.map((c) => (
                    <option key={c}>{c}</option>
                  ))}
                </select>
              </div>

              <div className="entries" style={{ marginTop: 12 }}>
                <h2>Мои записи</h2>
                {loading && <p>Загрузка...</p>}
                {!loading && filtered.length === 0 && (
                  <p>Не найдено записей.</p>
                )}
                <EntriesList
                  entries={filtered}
                  onUpdate={updateEntry}
                  onDelete={deleteEntry}
                  uploadImage={uploadImage}
                  removeImage={removeImage}
                />
              </div>
            </>
          )}
        </section>

        <section className="right-panel">
          <Map
            entries={entries}
            apiKey={YANDEX_API_KEY}
            onMapClick={(lat, lon) => {
              setSelectedLat(lat);
              setSelectedLon(lon);
            }}
          />
        </section>
      </main>

      <footer className="footer">Арсений Ступников — Travel Journal</footer>
    </div>
  );
}

/* ---------------- Header & Auth ---------------- */

function Header({ user, onSignOut, dark, setDark }) {
  return (
    <header className="header">
      <div>
        <h1>Журнал путешествий</h1>
        <p className="tag">React • Supabase • Яндекс.Карты</p>
      </div>

      <div className="header-actions">
        <button className="btn small" onClick={() => setDark(!dark)}>
          {dark ? "☀️ Светлая" : "🌙 Тёмная"}
        </button>
        {user ? (
          <>
            <div className="user-badge">
              <strong>{user.email}</strong>
            </div>
            <button className="btn small" onClick={onSignOut}>
              Выйти
            </button>
          </>
        ) : (
          <div className="user-badge">Не в системе</div>
        )}
      </div>
    </header>
  );
}

function AuthForm({ onSignIn }) {
  const [email, setEmail] = useState("");
  const [sending, setSending] = useState(false);
  const [note, setNote] = useState("");

  async function submit(e) {
    e.preventDefault();
    setSending(true);
    await onSignIn(email);
    setNote(`Письмо отправлено: ${email}`);
    setSending(false);
  }

  return (
    <form className="auth-form" onSubmit={submit}>
      <label>
        Введите email для входа (magic link)
        <input
          type="email"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder="you@example.com"
        />
      </label>
      <div className="auth-row">
        <button className="btn" type="submit" disabled={sending}>
          {sending ? "Отправляем..." : "Войти по почте"}
        </button>
      </div>
      {note && (
        <div className="muted" style={{ marginTop: 8 }}>
          {note}
        </div>
      )}
    </form>
  );
}

/* ---------------- EntryForm ---------------- */

function EntryForm({
  onAdd,
  selectedLat,
  selectedLon,
  setSelectedLat,
  setSelectedLon,
  categories,
  setCategories,
  uploadImage,
}) {
  const [title, setTitle] = useState("");
  const [notes, setNotes] = useState("");
  const [lat, setLat] = useState("");
  const [lon, setLon] = useState("");
  const [saving, setSaving] = useState(false);
  const [category, setCategory] = useState("Другое");
  const fileRef = useRef(null);

  useEffect(() => {
    if (selectedLat !== "" && selectedLat !== lat) setLat(String(selectedLat));
  }, [selectedLat]);
  useEffect(() => {
    if (selectedLon !== "" && selectedLon !== lon) setLon(String(selectedLon));
  }, [selectedLon]);

  async function submit(e) {
    e.preventDefault();
    if (!title) return;
    setSaving(true);
    const newEntry = await onAdd({
      title,
      notes,
      lat: lat ? parseFloat(lat) : null,
      lon: lon ? parseFloat(lon) : null,
      category,
    });
    if (newEntry) {
      // upload file if chosen
      if (
        fileRef.current &&
        fileRef.current.files &&
        fileRef.current.files[0]
      ) {
        await uploadImage(fileRef.current.files[0], newEntry.id);
        fileRef.current.value = "";
      }
      // add category to list if new
      if (category && !categories.includes(category))
        setCategories((c) => [category, ...c]);
      setTitle("");
      setNotes("");
      setLat("");
      setLon("");
      setCategory("Другое");
    }
    setSaving(false);
  }

  return (
    <form className="entry-form" onSubmit={submit}>
      <h2>Новая запись</h2>
      <label>
        Заголовок
        <input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="Например: Прогулка по Праге"
        />
      </label>
      <label>
        Заметки
        <textarea
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          placeholder="Что запомнилось..."
        />
      </label>

      <div className="coords" style={{ alignItems: "flex-start" }}>
        <label>
          Широта
          <input
            value={lat}
            onChange={(e) => setLat(e.target.value)}
            placeholder="55.7558"
          />
        </label>
        <label>
          Долгота
          <input
            value={lon}
            onChange={(e) => setLon(e.target.value)}
            placeholder="37.6173"
          />
        </label>
      </div>

      <label style={{ marginTop: 8 }}>
        Категория
        <input
          list="cats"
          value={category}
          onChange={(e) => setCategory(e.target.value)}
        />
        <datalist id="cats">
          {categories.map((c) => (
            <option key={c} value={c} />
          ))}
        </datalist>
      </label>

      <label style={{ marginTop: 8 }}>
        Фото (опционально)
        <input type="file" accept="image/*" ref={fileRef} />
      </label>

      <div className="btn-row">
        <button className="btn" type="submit" disabled={saving}>
          {saving ? "Сохраняю..." : "Сохранить"}
        </button>
        <button
          type="button"
          className="btn secondary"
          onClick={() => {
            if (!navigator.geolocation) return;
            navigator.geolocation.getCurrentPosition((pos) => {
              const lt = pos.coords.latitude.toFixed(6);
              const ln = pos.coords.longitude.toFixed(6);
              setLat(lt);
              setLon(ln);
              setSelectedLat(lt);
              setSelectedLon(ln);
            });
          }}
        >
          Моя геопозиция
        </button>
      </div>
    </form>
  );
}

/* ---------------- EntriesList ---------------- */

function EntriesList({
  entries,
  onUpdate,
  onDelete,
  uploadImage,
  removeImage,
}) {
  const [editingId, setEditingId] = useState(null);
  const [editTitle, setEditTitle] = useState("");
  const [editNotes, setEditNotes] = useState("");
  const fileRef = useRef(null);

  function startEdit(e) {
    setEditingId(e.id);
    setEditTitle(e.title || "");
    setEditNotes(e.notes || "");
  }

  async function saveEdit(id) {
    await onUpdate(id, { title: editTitle, notes: editNotes });
    setEditingId(null);
  }

  async function handleUpload(id) {
    if (!fileRef.current || !fileRef.current.files || !fileRef.current.files[0])
      return;
    await uploadImage(fileRef.current.files[0], id);
    fileRef.current.value = "";
  }

  return (
    <div className="list">
      {entries.map((e) => (
        <article key={e.id} className="entry">
          {editingId === e.id ? (
            <>
              <input
                className="edit-input"
                value={editTitle}
                onChange={(ev) => setEditTitle(ev.target.value)}
              />
              <textarea
                className="edit-textarea"
                value={editNotes}
                onChange={(ev) => setEditNotes(ev.target.value)}
              />
              <div className="btn-row">
                <button className="btn" onClick={() => saveEdit(e.id)}>
                  Сохранить
                </button>
                <button
                  className="btn secondary"
                  onClick={() => setEditingId(null)}
                >
                  Отмена
                </button>
              </div>
            </>
          ) : (
            <>
              <h3>{e.title}</h3>
              <div className="meta">
                {e.created_at ? new Date(e.created_at).toLocaleString() : ""}
              </div>
              <p>{e.notes}</p>
              {e.category && (
                <div
                  style={{ fontSize: 13, color: "#475569", marginBottom: 6 }}
                >
                  {e.category}
                </div>
              )}
              {e.lat != null && e.lon != null && (
                <div className="coords-inline">
                  {Number(e.lat).toFixed(5)}, {Number(e.lon).toFixed(5)}
                </div>
              )}

              {/* images */}
              <div
                style={{
                  display: "flex",
                  gap: 8,
                  marginTop: 8,
                  flexWrap: "wrap",
                }}
              >
                {e.imagesUrl &&
                  e.imagesUrl.map((img) => (
                    <div key={img.id} style={{ position: "relative" }}>
                      <img
                        src={img.url}
                        alt=""
                        style={{
                          width: 110,
                          height: 80,
                          objectFit: "cover",
                          borderRadius: 8,
                          border: "1px solid #eee",
                        }}
                      />
                      <button
                        className="btn small"
                        style={{ position: "absolute", right: 6, top: 6 }}
                        onClick={() => removeImage(img)}
                      >
                        Удалить
                      </button>
                    </div>
                  ))}
              </div>

              <div style={{ marginTop: 8 }}>
                <input ref={fileRef} type="file" accept="image/*" />
                <button
                  className="btn small"
                  style={{ marginLeft: 8 }}
                  onClick={() => handleUpload(e.id)}
                >
                  Загрузить фото
                </button>
              </div>

              <div className="btn-row" style={{ marginTop: 10 }}>
                <button className="btn" onClick={() => startEdit(e)}>
                  ✏ Редактировать
                </button>
                <button className="btn danger" onClick={() => onDelete(e.id)}>
                  🗑 Удалить
                </button>
              </div>
            </>
          )}
        </article>
      ))}
    </div>
  );
}

/* ---------------- Map component (Yandex) ---------------- */

function Map({ entries, apiKey, onMapClick }) {
  const containerRef = useRef(null);
  const mapRef = useRef(null);
  const tempMarkerRef = useRef(null);

  useEffect(() => {
    if (!apiKey) return;

    function initYm() {
      if (!window.ymaps) return;
      window.ymaps.ready(() => {
        if (!mapRef.current) {
          mapRef.current = new window.ymaps.Map(containerRef.current, {
            center:
              entries.length > 0 &&
              entries[0].lat != null &&
              entries[0].lon != null
                ? [entries[0].lat, entries[0].lon]
                : [55.76, 37.64],
            zoom: 5,
            controls: ["zoomControl", "searchControl"],
          });

          mapRef.current.events.add("click", (e) => {
            const coords = e.get("coords");
            const [lat, lon] = coords;
            const flat = Number(lat).toFixed(6);
            const flon = Number(lon).toFixed(6);
            if (onMapClick) onMapClick(flat, flon);

            if (tempMarkerRef.current) {
              try {
                mapRef.current.geoObjects.remove(tempMarkerRef.current);
              } catch {}
            }
            const marker = new window.ymaps.Placemark(
              coords,
              {},
              { draggable: false }
            );
            tempMarkerRef.current = marker;
            mapRef.current.geoObjects.add(marker);
          });
        }

        // draw markers
        updatePlacemarks();
      });
    }

    if (!document.getElementById("yandex-maps-script")) {
      const script = document.createElement("script");
      script.id = "yandex-maps-script";
      script.src = `https://api-maps.yandex.ru/2.1/?apikey=${apiKey}&lang=ru_RU`;
      script.async = true;
      script.onload = initYm;
      document.head.appendChild(script);
    } else initYm();

    function updatePlacemarks() {
      if (!mapRef.current || !window.ymaps) return;
      const keepTemp = tempMarkerRef.current;
      mapRef.current.geoObjects.removeAll();

      const points = [];
      entries.forEach((e) => {
        if (e.lat != null && e.lon != null) {
          const placemark = new window.ymaps.Placemark([e.lat, e.lon], {
            balloonContentHeader: e.title,
            balloonContentBody: e.notes,
          });
          mapRef.current.geoObjects.add(placemark);
          points.push([e.lat, e.lon]);
        }
      });

      if (keepTemp) mapRef.current.geoObjects.add(keepTemp);

      try {
        if (points.length > 0)
          mapRef.current.setBounds(window.ymaps.geoQuery(points).getBounds(), {
            checkZoomRange: true,
            zoomMargin: [20, 20],
          });
      } catch {}
    }
    // redraw when entries change
  }, [entries, apiKey, onMapClick]);

  return (
    <div className="map-wrap">
      {!apiKey && (
        <div className="no-key">
          YANDEX API KEY не задан. Карта не будет загружена.
        </div>
      )}
      <div ref={containerRef} className="map-container" />
    </div>
  );
}
