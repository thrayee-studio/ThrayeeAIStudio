import { useEffect, useMemo, useState, type ChangeEvent } from "react";
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  BadgeCheck,
  Clapperboard,
  Download,
  Film,
  ImagePlus,
  LoaderCircle,
  Music2,
  Play,
  Plus,
  RotateCw,
  ShieldAlert,
  Sparkles,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { api } from "../api";
import "./VideoStudioPage.css";
import type {
  AudioStudioCapabilities,
  AudioTranscriptionRecord,
  CreativeImage,
  Project,
  VideoAsset,
  VideoClipEdit,
  VideoGenerationSettings,
  VideoJob,
  VideoJobLog,
  VideoPreset,
  VideoRenderSettings,
  VideoStudioCapabilities,
} from "../../server/types";
import type { TtsVoiceId } from "../../server/audio-ai";

type VideoTab = "edit" | "image-to-video";
type TimelineEntry = VideoClipEdit;
const maxTimelineEntries = 8;
const ttsVoices = ["alloy", "ash", "ballad", "coral", "echo", "fable", "onyx", "nova", "sage", "shimmer"] as const;

const presets: Array<{ value: VideoPreset; label: string; ratio: string }> = [
  { value: "instagram-reels", label: "Instagram Reels", ratio: "9:16" },
  { value: "youtube-shorts", label: "YouTube Shorts", ratio: "9:16" },
  { value: "youtube-video", label: "YouTube video", ratio: "16:9" },
  { value: "square", label: "Square social", ratio: "1:1" },
];

const defaultRenderSettings: VideoRenderSettings = {
  clips: [],
  preset: "instagram-reels",
  transition: "cut",
  stabilize: false,
  exposure: 0,
  contrast: 1,
  saturation: 1,
  musicAssetId: null,
  musicVolume: 0.6,
  voiceoverAssetId: null,
  voiceoverVolume: 1,
  includeSourceAudio: true,
  sourceAudioVolume: 1,
  cleanAudio: false,
  normalizeAudio: false,
  subtitleSrt: "",
  textOverlay: "",
  textPosition: "bottom",
  includeBrandLogo: false,
  logoPosition: "bottom-right",
};

export default function VideoStudioPage() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectId, setProjectId] = useState("");
  const [assets, setAssets] = useState<VideoAsset[]>([]);
  const [images, setImages] = useState<CreativeImage[]>([]);
  const [jobs, setJobs] = useState<VideoJob[]>([]);
  const [capabilities, setCapabilities] = useState<VideoStudioCapabilities | null>(null);
  const [audioCapabilities, setAudioCapabilities] = useState<AudioStudioCapabilities | null>(null);
  const [transcriptions, setTranscriptions] = useState<AudioTranscriptionRecord[]>([]);
  const [transcriptionAssetId, setTranscriptionAssetId] = useState("");
  const [voiceText, setVoiceText] = useState("");
  const [voiceStyle, setVoiceStyle] = useState("");
  const [voice, setVoice] = useState<TtsVoiceId>("alloy");
  const [voiceSpeed, setVoiceSpeed] = useState(1);
  const [brandLogoAvailable, setBrandLogoAvailable] = useState(false);
  const [tab, setTab] = useState<VideoTab>("edit");
  const [timeline, setTimeline] = useState<TimelineEntry[]>([]);
  const [clipDurations, setClipDurations] = useState<Record<string, number>>({});
  const [previewSelection, setPreviewSelection] = useState("");
  const [renderSettings, setRenderSettings] = useState(defaultRenderSettings);
  const [includeOriginals, setIncludeOriginals] = useState(false);
  const [generationSelection, setGenerationSelection] = useState("");
  const [generationPrompt, setGenerationPrompt] = useState("");
  const [motion, setMotion] = useState<VideoGenerationSettings["motion"]>("slow-reveal");
  const [generationDuration, setGenerationDuration] = useState<3 | 4 | 5>(4);
  const [uploadProgress, setUploadProgress] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [jobLogs, setJobLogs] = useState<Record<string, VideoJobLog[]>>({});

  useEffect(() => {
    let active = true;
    void Promise.all([
      api.listProjects(),
      api.getVideoCapabilities(),
      api.getBrandSettings(),
      api.getAudioStudioCapabilities(),
    ]).then(([projectRows, status, brand, audioStatus]) => {
      if (!active) return;
      setProjects(projectRows);
      setProjectId(projectRows[0]?.id ?? "");
      setCapabilities(status);
      setAudioCapabilities(audioStatus);
      setBrandLogoAvailable(Boolean(brand.logoUrl));
    }).catch((reason: unknown) => {
      if (active) {
        setError(reason instanceof Error ? reason.message : "Unable to open Video Studio.");
        setCapabilities({
          renderConfigured: false,
          generationConfigured: false,
          message: "The separate video worker is unavailable.",
          generationModel: null,
        });
      }
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!projectId) {
      setAssets([]);
      setJobs([]);
      setImages([]);
      setTimeline([]);
      return;
    }
    let active = true;
    setTimeline([]);
    setClipDurations({});
    setAssets([]);
    setJobs([]);
    setImages([]);
    setGenerationSelection("");
    void Promise.all([
      api.listVideoAssets(projectId),
      api.listVideoJobs(projectId),
      api.listVideoTranscriptions(projectId),
    ]).then(([assetRows, jobRows, transcriptionRows]) => {
      if (!active) return;
      setAssets(assetRows);
      setJobs(jobRows);
      setTranscriptions(transcriptionRows);
      setTranscriptionAssetId((current) => current && assetRows.some((asset) => asset.id === current)
        ? current
        : assetRows.find((asset) => asset.kind !== "clip" && ["audio/mpeg", "audio/mp4", "audio/wav", "audio/webm"].includes(asset.mimeType))?.id ?? "");
    }).catch((reason: unknown) => {
      if (active) setError(reason instanceof Error ? reason.message : "Unable to load project video assets.");
    });
    return () => { active = false; };
  }, [projectId]);

  useEffect(() => {
    if (!projectId) return undefined;
    let active = true;
    void api.listCreativeImages(projectId, includeOriginals).then((rows) => {
      if (!active) return;
      setImages(rows);
      setGenerationSelection((current) => current && rows.some((image) =>
        `${image.sourceType}:${image.id}` === current)
        ? current
        : `${rows.find((image) => image.isApproved)?.sourceType ?? rows[0]?.sourceType ?? ""}:${rows.find((image) => image.isApproved)?.id ?? rows[0]?.id ?? ""}`);
    }).catch((reason: unknown) => {
      if (active) setError(reason instanceof Error ? reason.message : "Unable to load project photographs.");
    });
    return () => { active = false; };
  }, [includeOriginals, projectId]);

  const activeJobIds = jobs.filter((job) => job.status === "queued" || job.status === "running").map((job) => job.id).join(",");
  useEffect(() => {
    if (!activeJobIds) return undefined;
    const timer = window.setInterval(() => {
      for (const id of activeJobIds.split(",")) {
        void api.refreshVideoJob(id).then((updated) => {
          setJobs((current) => current.map((job) => job.id === updated.id ? updated : job));
        }).catch((reason: unknown) => {
          setError(reason instanceof Error ? reason.message : "Unable to refresh video job progress.");
        });
      }
    }, 2500);
    return () => window.clearInterval(timer);
  }, [activeJobIds]);

  const projectAssets = useMemo(() => assets.filter((asset) => asset.projectId === projectId), [assets, projectId]);
  const videoAssets = useMemo(() => projectAssets.filter((asset) => asset.kind === "clip"), [projectAssets]);
  const musicAssets = useMemo(() => projectAssets.filter((asset) => asset.kind === "music"), [projectAssets]);
  const voiceoverAssets = useMemo(() => projectAssets.filter((asset) => asset.kind === "voiceover"), [projectAssets]);
  const transcribableAssets = useMemo(() => projectAssets.filter((asset) =>
    asset.kind !== "clip" && ["audio/mpeg", "audio/mp4", "audio/wav", "audio/webm"].includes(asset.mimeType)), [projectAssets]);
  const selectedImage = images.find((image) => `${image.sourceType}:${image.id}` === generationSelection);
  const currentProject = projects.find((project) => project.id === projectId);
  const timelineReady = timeline.length > 0 && timeline.every((clip) => {
    const duration = clipDurations[`${clip.sourceType}:${clip.assetId}`];
    return clip.endSeconds > clip.startSeconds
      && clip.endSeconds - clip.startSeconds >= (renderSettings.transition === "fade" ? 1 : 0.25)
      && (clip.sourceType !== "video" || Boolean(duration && clip.endSeconds <= duration + 0.05));
  });
  const selectedPreview = previewSelection || (timeline[0] ? `${timeline[0].sourceType}:${timeline[0].assetId}` : "");
  const previewImage = images.find((image) => `${image.sourceType}:${image.id}` === selectedPreview);
  const previewVideo = videoAssets.find((asset) => `video:${asset.id}` === selectedPreview);
  const projectJobs = jobs.filter((job) => job.projectId === projectId);
  const latestCompleteJob = projectJobs.find((job) => job.status === "completed" && job.resultUrl);

  const updateTimelineItem = (index: number, patch: Partial<TimelineEntry>) => {
    setTimeline((current) => current.map((item, currentIndex) => currentIndex === index ? { ...item, ...patch } : item));
  };
  const addVideoToTimeline = (asset: VideoAsset) => {
    if (timeline.some((item) => item.sourceType === "video" && item.assetId === asset.id)) return;
    if (timeline.length >= maxTimelineEntries) {
      setError(`A rendered video can contain at most ${maxTimelineEntries} timeline segments.`);
      return;
    }
    setTimeline((current) => [...current, {
      assetId: asset.id,
      sourceType: "video",
      startSeconds: 0,
      endSeconds: clipDurations[`video:${asset.id}`] ?? 0,
    }]);
    setPreviewSelection(`video:${asset.id}`);
  };
  const addImageToTimeline = (image: CreativeImage) => {
    if (timeline.some((item) => item.assetId === image.id && item.sourceType === image.sourceType)) return;
    if (timeline.length >= maxTimelineEntries) {
      setError(`A rendered video can contain at most ${maxTimelineEntries} timeline segments.`);
      return;
    }
    setTimeline((current) => [...current, {
      assetId: image.id,
      sourceType: image.sourceType,
      startSeconds: 0,
      endSeconds: 4,
    }]);
    setClipDurations((current) => ({ ...current, [`${image.sourceType}:${image.id}`]: 4 }));
    setPreviewSelection(`${image.sourceType}:${image.id}`);
  };
  const moveTimelineItem = (index: number, offset: -1 | 1) => {
    setTimeline((current) => {
      const target = index + offset;
      if (target < 0 || target >= current.length) return current;
      const next = [...current];
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
  };

  const uploadClips = async (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    event.target.value = "";
    if (!files.length || !projectId) return;
    setUploadProgress(0);
    setError("");
    setMessage("");
    try {
      const uploaded = await api.uploadVideoClips(projectId, files, setUploadProgress);
      setAssets((current) => [...uploaded, ...current]);
      setMessage(`${uploaded.length} original ${uploaded.length === 1 ? "clip" : "clips"} stored unchanged.`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Video upload failed.");
    } finally {
      setUploadProgress(null);
    }
  };
  const uploadMusic = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || !projectId) return;
    setUploadProgress(0);
    setError("");
    try {
      const uploaded = await api.uploadVideoMusic(projectId, file, setUploadProgress);
      setAssets((current) => [...uploaded, ...current]);
      setRenderSettings((current) => ({ ...current, musicAssetId: uploaded[0]?.id ?? null }));
      setMessage("Background music stored as a separate original file.");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Background music upload failed.");
    } finally {
      setUploadProgress(null);
    }
  };
  const uploadVoiceover = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || !projectId) return;
    setUploadProgress(0);
    setError("");
    try {
      const uploaded = await api.uploadVideoVoiceover(projectId, file, setUploadProgress);
      setAssets((current) => [...uploaded, ...current]);
      setRenderSettings((current) => ({ ...current, voiceoverAssetId: uploaded[0]?.id ?? null }));
      setTranscriptionAssetId(uploaded[0]?.id ?? "");
      setMessage("Voice-over stored as a separate original file.");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Voice-over upload failed.");
    } finally {
      setUploadProgress(null);
    }
  };
  const generateVoiceover = async () => {
    if (!projectId || !voiceText.trim()) return;
    setBusy(true);
    setError("");
    try {
      const asset = await api.generateVideoVoiceover(projectId, {
        text: voiceText,
        voice,
        speed: voiceSpeed,
        style: voiceStyle,
      });
      setAssets((current) => [asset, ...current.filter((item) => item.id !== asset.id)]);
      setRenderSettings((current) => ({ ...current, voiceoverAssetId: asset.id }));
      setTranscriptionAssetId(asset.id);
      setMessage("Generated voice-over added to the project. Preview it before rendering.");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Voice-over generation failed.");
    } finally {
      setBusy(false);
    }
  };
  const transcribeAudio = async () => {
    if (!projectId || !transcriptionAssetId) return;
    setBusy(true);
    setError("");
    try {
      const transcription = await api.transcribeVideoAudio(projectId, { assetId: transcriptionAssetId });
      setTranscriptions((current) => [transcription, ...current.filter((item) => item.id !== transcription.id)]);
      setRenderSettings((current) => ({ ...current, subtitleSrt: transcription.subtitlesSrt }));
      setMessage(transcription.subtitlesSrt
        ? "Transcript and timed subtitles are ready. Edit the subtitle track before rendering."
        : "Transcript is ready. This audio did not return timed subtitle cues.");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Audio transcription failed.");
    } finally {
      setBusy(false);
    }
  };

  const submitRender = async () => {
    if (!projectId || !timelineReady) return;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const job = await api.createVideoRenderJob(projectId, { ...renderSettings, clips: timeline });
      setJobs((current) => [job, ...current.filter((item) => item.id !== job.id)]);
      setMessage(job.status === "failed" ? job.errorMessage ?? "The render worker did not accept this job." : "Render queued on the separate video worker.");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Unable to submit the video render.");
    } finally {
      setBusy(false);
    }
  };
  const submitGeneration = async () => {
    if (!projectId || !selectedImage) return;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const job = await api.createImageToVideoJob(projectId, {
        imageId: selectedImage.id,
        sourceType: selectedImage.sourceType,
        prompt: generationPrompt,
        motion,
        durationSeconds: generationDuration,
        preset: renderSettings.preset,
      });
      setJobs((current) => [job, ...current.filter((item) => item.id !== job.id)]);
      setMessage(job.status === "failed" ? job.errorMessage ?? "Generation was not started." : "Image-to-video generation queued. Review the result before use.");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Unable to submit image-to-video generation.");
    } finally {
      setBusy(false);
    }
  };
  const retryJob = async (job: VideoJob) => {
    setBusy(true);
    setError("");
    try {
      const updated = await api.retryVideoJob(job.id);
      setJobs((current) => current.map((item) => item.id === updated.id ? updated : item));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Unable to retry the video job.");
    } finally {
      setBusy(false);
    }
  };
  const reviewJob = async (jobId: string, status: "approved" | "rejected") => {
    try {
      const updated = await api.reviewVideoJob(jobId, status);
      setJobs((current) => current.map((job) => job.id === updated.id ? updated : job));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Unable to save the human review decision.");
    }
  };
  const loadLogs = async (jobId: string) => {
    try {
      const entries = await api.getVideoJobLogs(jobId);
      setJobLogs((current) => ({ ...current, [jobId]: entries }));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Unable to load video job logs.");
    }
  };

  if (loading) return <div className="loading-state"><LoaderCircle className="spin" size={22} /> Opening Video Studio…</div>;

  return (
    <section className="video-studio-page" aria-labelledby="video-studio-title">
      <div className="page-heading">
        <div>
          <div className="eyebrow"><span className="eyebrow-dot" /> PHASE 4 · PROJECT FOOTAGE</div>
          <h1 id="video-studio-title">Video Studio<span className="heading-period">.</span></h1>
          <p className="page-subtitle">Shape the footage as it happened. The source clips remain untouched.</p>
        </div>
        <span className={`video-worker-pill ${capabilities?.renderConfigured ? "is-ready" : ""}`}>
          <span />{capabilities?.renderConfigured ? "Render worker connected" : "Render worker unavailable"}
        </span>
      </div>

      {capabilities && <div className={`video-availability ${capabilities.renderConfigured ? "is-ready" : ""}`} role="status">
        <Clapperboard size={16} /><span>{capabilities.message}</span>
        {!capabilities.generationConfigured && <small>AI image-to-video is disabled; standard editing is separate.</small>}
      </div>}
      {error && <div className="error-banner" role="alert"><span>{error}</span><button aria-label="Dismiss error" onClick={() => setError("")}><X size={15} /></button></div>}
      {message && <div className="success-banner" role="status"><span>{message}</span><button aria-label="Dismiss message" onClick={() => setMessage("")}><X size={15} /></button></div>}

      {!projects.length ? (
        <div className="list-empty"><h2>Create a landscape project first.</h2><p>Upload footage to a project before opening Video Studio.</p></div>
      ) : (
        <>
          <div className="video-project-toolbar">
            <label>Project
              <select value={projectId} onChange={(event) => {
                setProjectId(event.target.value);
                setPreviewSelection("");
                setRenderSettings(defaultRenderSettings);
                setError("");
              }}>
                {projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
              </select>
            </label>
            <span>{currentProject?.location ?? ""}</span>
          </div>

          <div className="video-studio-tabs" role="tablist" aria-label="Video Studio workflow">
            <button type="button" role="tab" aria-selected={tab === "edit"} className={tab === "edit" ? "is-active" : ""} onClick={() => setTab("edit")}><Film size={14} /> Edit footage</button>
            <button type="button" role="tab" aria-selected={tab === "image-to-video"} className={tab === "image-to-video" ? "is-active" : ""} onClick={() => setTab("image-to-video")}><Sparkles size={14} /> Image to video {!capabilities?.generationConfigured && <span>OFF</span>}</button>
          </div>

          {tab === "edit" ? (
            <div className="video-workspace">
              <div className="video-editor-main">
                <section className="video-card">
                  <div className="video-card-heading"><div><span>PROJECT FOOTAGE</span><strong>Clips and music</strong></div><span>{videoAssets.length} clips · {musicAssets.length} tracks</span></div>
                  <div className="video-upload-actions">
                    <label className="button button-secondary"><Upload size={14} />Add video clips<input type="file" multiple accept=".mp4,.mov,.m4v,.webm,.3gp,video/mp4,video/quicktime,video/webm,video/3gpp" onChange={(event) => void uploadClips(event)} disabled={uploadProgress !== null} /></label>
                    <label className="button button-secondary"><Music2 size={14} />Add background music<input type="file" accept=".mp3,.m4a,.aac,.wav,.ogg,.flac,audio/mpeg,audio/mp4,audio/aac,audio/wav,audio/ogg,audio/flac" onChange={(event) => void uploadMusic(event)} disabled={uploadProgress !== null} /></label>
                    {uploadProgress !== null && <span className="video-upload-progress" role="status">{uploadProgress}% uploaded</span>}
                  </div>
                  <p className="video-help">MP4, MOV, WebM, and 3GP clips · per-file limit configured by the administrator. Originals are stored privately and never overwritten.</p>
                  {videoAssets.length > 0 ? (
                    <div className="video-asset-list">
                      {videoAssets.map((asset) => {
                        const added = timeline.some((item) => item.sourceType === "video" && item.assetId === asset.id);
                        return <article className="video-asset-row" key={asset.id}>
                          <video src={asset.fileUrl} muted preload="metadata" onLoadedMetadata={(event) => {
                            const duration = event.currentTarget.duration;
                            if (!Number.isFinite(duration)) return;
                            setClipDurations((current) => ({ ...current, [`video:${asset.id}`]: duration }));
                            setTimeline((current) => current.map((item) => item.sourceType === "video" && item.assetId === asset.id && item.endSeconds <= 0
                              ? { ...item, endSeconds: duration }
                              : item));
                          }} />
                          <div><strong title={asset.originalName}>{asset.originalName}</strong><span>{formatBytes(asset.sizeBytes)} · {new Date(asset.createdAt).toLocaleDateString()}</span></div>
                          <button type="button" className="button button-quiet" onClick={() => addVideoToTimeline(asset)} disabled={added || timeline.length >= maxTimelineEntries}><Plus size={13} />{added ? "On timeline" : "Add to timeline"}</button>
                        </article>;
                      })}
                    </div>
                  ) : <div className="video-empty"><Film size={20} /><strong>No video clips uploaded</strong><span>Choose multiple MP4, MOV, WebM, or mobile 3GP clips to start editing.</span></div>}
                  {musicAssets.length > 0 && <div className="video-music-select">
                    <label>Background music
                      <select value={renderSettings.musicAssetId ?? ""} onChange={(event) => setRenderSettings((current) => ({ ...current, musicAssetId: event.target.value || null }))}>
                        <option value="">No background music</option>
                        {musicAssets.map((asset) => <option key={asset.id} value={asset.id}>{asset.originalName}</option>)}
                      </select>
                    </label>
                    {renderSettings.musicAssetId && <audio controls preload="metadata" src={musicAssets.find((asset) => asset.id === renderSettings.musicAssetId)?.fileUrl} />}
                  </div>}
                </section>

                <section className="video-card">
                  <div className="video-card-heading"><div><span>AUDIO · ACCESSIBILITY</span><strong>Voice-over and subtitles</strong></div><span>{voiceoverAssets.length} voice-overs</span></div>
                  {audioCapabilities && <p className="video-help">{audioCapabilities.message}</p>}
                  <div className="video-upload-actions">
                    <label className="button button-secondary"><Upload size={14} />Upload voice-over<input type="file" accept=".mp3,.m4a,.aac,.wav,.ogg,.flac,.webm,audio/mpeg,audio/mp4,audio/aac,audio/wav,audio/ogg,audio/flac,audio/webm" onChange={(event) => void uploadVoiceover(event)} disabled={uploadProgress !== null} /></label>
                    {uploadProgress !== null && <span className="video-upload-progress" role="status">{uploadProgress}% uploaded</span>}
                  </div>
                  {voiceoverAssets.length > 0 && <div className="video-music-select">
                    <label>Voice-over track
                      <select value={renderSettings.voiceoverAssetId ?? ""} onChange={(event) => setRenderSettings((current) => ({ ...current, voiceoverAssetId: event.target.value || null }))}>
                        <option value="">No voice-over</option>
                        {voiceoverAssets.map((asset) => <option key={asset.id} value={asset.id}>{asset.originalName}</option>)}
                      </select>
                    </label>
                    {renderSettings.voiceoverAssetId && <audio controls preload="metadata" src={voiceoverAssets.find((asset) => asset.id === renderSettings.voiceoverAssetId)?.fileUrl} />}
                  </div>}
                  <div className="video-settings-fields">
                    <label>Voice-over script<textarea rows={3} maxLength={4000} value={voiceText} onChange={(event) => setVoiceText(event.target.value)} placeholder="Write the narration for this project" /></label>
                    <label>AI voice<select value={voice} onChange={(event) => setVoice(event.target.value as TtsVoiceId)}>{ttsVoices.map((voiceId) => <option key={voiceId} value={voiceId}>{voiceId}</option>)}</select></label>
                    <RangeSetting label="Speech speed" min={0.75} max={1.25} step={0.05} value={voiceSpeed} onChange={setVoiceSpeed} />
                    <label>Delivery notes<input maxLength={500} value={voiceStyle} onChange={(event) => setVoiceStyle(event.target.value)} placeholder="Warm, clear, and conversational" /></label>
                    <button type="button" className="button button-secondary" onClick={() => void generateVoiceover()} disabled={!audioCapabilities?.speechConfigured || !voiceText.trim() || busy}>
                      {busy ? <LoaderCircle className="spin" size={14} /> : <Sparkles size={14} />}Generate voice-over
                    </button>
                    {!audioCapabilities?.speechConfigured && <small className="video-disabled-help">Set OPENAI_API_KEY on the server to enable generated narration and transcription.</small>}
                  </div>
                  <div className="video-settings-fields">
                    <label>Transcribe audio<select value={transcriptionAssetId} onChange={(event) => setTranscriptionAssetId(event.target.value)}>
                      <option value="">Choose an audio track</option>
                      {transcribableAssets.map((asset) => <option key={asset.id} value={asset.id}>{asset.originalName}</option>)}
                    </select></label>
                    <button type="button" className="button button-secondary" onClick={() => void transcribeAudio()} disabled={!audioCapabilities?.transcriptionConfigured || !transcriptionAssetId || busy}>
                      {busy ? <LoaderCircle className="spin" size={14} /> : <Music2 size={14} />}Transcribe and time subtitles
                    </button>
                  </div>
                  {transcriptions.length > 0 && <div className="video-transcription-list">
                    {transcriptions.map((item) => <button key={item.id} type="button" className="button button-quiet" onClick={() => setRenderSettings((current) => ({ ...current, subtitleSrt: item.subtitlesSrt }))}>
                      Use subtitles from {projectAssets.find((asset) => asset.id === item.sourceAssetId)?.originalName ?? "audio"} · {new Date(item.createdAt).toLocaleDateString()}
                    </button>)}
                  </div>}
                  <label className="video-subtitle-editor">Editable SRT subtitle track<textarea rows={8} maxLength={24000} spellCheck={false} value={renderSettings.subtitleSrt} onChange={(event) => setRenderSettings((current) => ({ ...current, subtitleSrt: event.target.value }))} placeholder={"1\n00:00:00,000 --> 00:00:02,500\nYour subtitle text"} /></label>
                </section>

                <section className="video-card video-timeline-card">
                  <div className="video-card-heading"><div><span>EDIT SEQUENCE</span><strong>Timeline</strong></div><span>{timeline.length} segments</span></div>
                  {timeline.length ? <div className="video-timeline">
                    {timeline.map((item, index) => {
                      const sourceKey = `${item.sourceType}:${item.assetId}`;
                      const asset = item.sourceType === "video" ? videoAssets.find((value) => value.id === item.assetId) : undefined;
                      const image = item.sourceType !== "video" ? images.find((value) => value.id === item.assetId && value.sourceType === item.sourceType) : undefined;
                      const duration = clipDurations[sourceKey];
                      return <article className={`video-timeline-item ${selectedPreview === sourceKey ? "is-selected" : ""}`} key={sourceKey}>
                        <button type="button" className="video-timeline-preview" onClick={() => setPreviewSelection(sourceKey)} aria-label={`Preview ${asset?.originalName ?? image?.name ?? "timeline clip"}`}>
                          {asset ? <video src={asset.fileUrl} muted preload="metadata" onLoadedMetadata={(event) => {
                            const value = event.currentTarget.duration;
                            if (Number.isFinite(value)) {
                              setClipDurations((current) => ({ ...current, [sourceKey]: value }));
                              setTimeline((current) => current.map((entry) => entry.assetId === item.assetId && entry.sourceType === "video" && entry.endSeconds <= 0
                                ? { ...entry, endSeconds: value }
                                : entry));
                            }
                          }} /> : image ? <img src={image.imageUrl} alt="" /> : <Film size={20} />}
                        </button>
                        <div className="video-timeline-copy"><strong>{index + 1}. {asset?.originalName ?? image?.name ?? "Photo source"}</strong><span>{item.sourceType === "video" ? formatDuration(Math.max(0, item.endSeconds - item.startSeconds)) : "Photo slide"}{duration ? ` · ${formatDuration(duration)} source` : ""}</span></div>
                        <div className="video-trim-controls">
                          <label>In<input aria-label={`Clip ${index + 1} in point`} type="number" step="0.1" min="0" max={duration ?? 600} value={item.startSeconds} disabled={item.sourceType !== "video"} onChange={(event) => updateTimelineItem(index, { startSeconds: Number(event.target.value) })} /></label>
                          <label>{item.sourceType === "video" ? "Out" : "Slide seconds"}<input aria-label={`Clip ${index + 1} out point`} type="number" step="0.1" min={item.sourceType === "video" ? 0.25 : 1} max={item.sourceType === "video" ? duration ?? 600 : 10} value={item.endSeconds} onChange={(event) => updateTimelineItem(index, { endSeconds: Number(event.target.value) })} /></label>
                        </div>
                        <div className="video-timeline-actions">
                          <button type="button" className="icon-button" aria-label={`Move segment ${index + 1} up`} disabled={index === 0} onClick={() => moveTimelineItem(index, -1)}><ArrowUp size={14} /></button>
                          <button type="button" className="icon-button" aria-label={`Move segment ${index + 1} down`} disabled={index === timeline.length - 1} onClick={() => moveTimelineItem(index, 1)}><ArrowDown size={14} /></button>
                          <button type="button" className="icon-button" aria-label={`Remove segment ${index + 1}`} onClick={() => setTimeline((current) => current.filter((_entry, currentIndex) => currentIndex !== index))}><Trash2 size={14} /></button>
                        </div>
                      </article>;
                    })}
                  </div> : <div className="video-empty"><Clapperboard size={20} /><strong>Your timeline is ready</strong><span>Add uploaded video clips above, or add approved project photos for a simple cinematic slideshow.</span></div>}
                </section>

                <section className="video-card video-photo-slides">
                  <div className="video-card-heading"><div><span>PROJECT PHOTOGRAPHS</span><strong>Add still-image slides</strong></div><span>Approved edits first</span></div>
                  <label className="video-original-toggle"><input type="checkbox" checked={includeOriginals} onChange={(event) => {
                    setIncludeOriginals(event.target.checked);
                    if (!event.target.checked) {
                      setImages((current) => current.filter((image) => image.sourceType === "approved"));
                      setTimeline((current) => current.filter((item) => item.sourceType !== "original"));
                    }
                  }} /> Include original, unapproved project photos</label>
                  {images.length ? <div className="video-photo-list">
                    {images.map((image) => {
                      const isOnTimeline = timeline.some((item) => item.assetId === image.id && item.sourceType === image.sourceType);
                      return <button type="button" key={`${image.sourceType}:${image.id}`} className={`video-photo-choice ${isOnTimeline ? "is-selected" : ""}`} onClick={() => addImageToTimeline(image)} disabled={isOnTimeline || timeline.length >= maxTimelineEntries}>
                        <img src={image.imageUrl} alt="" /><span><strong>{image.name}</strong><small>{image.isApproved ? "Approved edit" : "Original · not approved"}</small></span><Plus size={14} />
                      </button>;
                    })}
                  </div> : <div className="video-empty compact"><ImagePlus size={18} /><span>No approved processed photos yet. Add originals only if you explicitly enable them.</span></div>}
                  {timeline.length >= maxTimelineEntries && <small className="video-disabled-help">Timeline limit reached: up to {maxTimelineEntries} segments per render.</small>}
                </section>
              </div>

              <aside className="video-editor-side">
                <section className="video-card video-preview-card">
                  <div className="video-card-heading"><div><span>PREVIEW</span><strong>{latestCompleteJob ? "Rendered result" : "Selected source"}</strong></div><Play size={15} /></div>
                  {latestCompleteJob?.resultUrl ? <video className="video-main-preview" src={latestCompleteJob.resultUrl} controls playsInline /> : previewVideo ? <video className="video-main-preview" src={previewVideo.fileUrl} controls playsInline /> : previewImage ? <img className="video-main-image" src={previewImage.imageUrl} alt={`Preview ${previewImage.name}`} /> : <div className="video-preview-empty"><Film size={23} /><span>Add a source clip or photo slide to preview.</span></div>}
                  {latestCompleteJob?.resultUrl && <a className="button button-secondary video-download" href={latestCompleteJob.resultUrl} download><Download size={14} />Download MP4</a>}
                </section>

                <section className="video-card">
                  <div className="video-card-heading"><div><span>OUTPUT</span><strong>Render settings</strong></div></div>
                  <div className="video-settings-fields">
                    <label>Export preset<select value={renderSettings.preset} onChange={(event) => setRenderSettings((current) => ({ ...current, preset: event.target.value as VideoPreset }))}>{presets.map((preset) => <option key={preset.value} value={preset.value}>{preset.label} · {preset.ratio}</option>)}</select></label>
                    <label>Transition<select value={renderSettings.transition} onChange={(event) => setRenderSettings((current) => ({ ...current, transition: event.target.value as VideoRenderSettings["transition"] }))}><option value="cut">Cut</option><option value="fade">1 second crossfade</option></select></label>
                    <label className="video-check"><input type="checkbox" checked={renderSettings.stabilize} onChange={(event) => setRenderSettings((current) => ({ ...current, stabilize: event.target.checked }))} /> Basic stabilization</label>
                    <RangeSetting label="Exposure" min={-1} max={1} step={0.05} value={renderSettings.exposure} onChange={(exposure) => setRenderSettings((current) => ({ ...current, exposure }))} />
                    <RangeSetting label="Contrast" min={0.5} max={1.5} step={0.05} value={renderSettings.contrast} onChange={(contrast) => setRenderSettings((current) => ({ ...current, contrast }))} />
                    <RangeSetting label="Saturation" min={0.5} max={1.5} step={0.05} value={renderSettings.saturation} onChange={(saturation) => setRenderSettings((current) => ({ ...current, saturation }))} />
                    {renderSettings.musicAssetId && <RangeSetting label="Music volume" min={0} max={1} step={0.05} value={renderSettings.musicVolume} onChange={(musicVolume) => setRenderSettings((current) => ({ ...current, musicVolume }))} />}
                    {renderSettings.voiceoverAssetId && <RangeSetting label="Voice-over volume" min={0} max={1} step={0.05} value={renderSettings.voiceoverVolume} onChange={(voiceoverVolume) => setRenderSettings((current) => ({ ...current, voiceoverVolume }))} />}
                    <label className="video-check"><input type="checkbox" checked={renderSettings.includeSourceAudio} onChange={(event) => setRenderSettings((current) => ({ ...current, includeSourceAudio: event.target.checked }))} /> Include source clip audio</label>
                    {renderSettings.includeSourceAudio && <RangeSetting label="Source audio volume" min={0} max={1} step={0.05} value={renderSettings.sourceAudioVolume} onChange={(sourceAudioVolume) => setRenderSettings((current) => ({ ...current, sourceAudioVolume }))} />}
                    <label className="video-check"><input type="checkbox" checked={renderSettings.cleanAudio} onChange={(event) => setRenderSettings((current) => ({ ...current, cleanAudio: event.target.checked }))} /> Reduce low/high background noise</label>
                    <label className="video-check"><input type="checkbox" checked={renderSettings.normalizeAudio} onChange={(event) => setRenderSettings((current) => ({ ...current, normalizeAudio: event.target.checked }))} /> Normalize final loudness</label>
                    <label>Text overlay<input value={renderSettings.textOverlay} maxLength={180} onChange={(event) => setRenderSettings((current) => ({ ...current, textOverlay: event.target.value }))} placeholder="A considered outdoor living space" /></label>
                    <label>Text placement<select value={renderSettings.textPosition} onChange={(event) => setRenderSettings((current) => ({ ...current, textPosition: event.target.value as VideoRenderSettings["textPosition"] }))}><option value="top">Top</option><option value="center">Center</option><option value="bottom">Bottom</option></select></label>
                    <label className="video-check"><input type="checkbox" checked={renderSettings.includeBrandLogo} disabled={!brandLogoAvailable} onChange={(event) => setRenderSettings((current) => ({ ...current, includeBrandLogo: event.target.checked }))} /> Add uploaded Thrayee logo</label>
                    {!brandLogoAvailable && <small className="video-disabled-help">Upload the official logo in Creative Studio to enable logo overlays.</small>}
                    <label>Logo position<select value={renderSettings.logoPosition} onChange={(event) => setRenderSettings((current) => ({ ...current, logoPosition: event.target.value as VideoRenderSettings["logoPosition"] }))}><option value="top-left">Top left</option><option value="top-right">Top right</option><option value="bottom-left">Bottom left</option><option value="bottom-right">Bottom right</option></select></label>
                  </div>
                  <button type="button" className="button button-primary video-render-button" onClick={() => void submitRender()} disabled={!capabilities?.renderConfigured || !timelineReady || busy}>
                    {busy ? <LoaderCircle className="spin" size={15} /> : <Clapperboard size={15} />}{busy ? "Submitting…" : "Render marketing video"}
                  </button>
                  {!capabilities?.renderConfigured && <small className="video-disabled-help">Configure the separate FFmpeg worker to render or download final videos.</small>}
                  {capabilities?.renderConfigured && !timelineReady && <small className="video-disabled-help">Add clips or image slides; set trim points after clip durations load.</small>}
                  <p className="video-no-publish">Exports are saved for download. This studio never publishes automatically.</p>
                </section>
              </aside>
            </div>
          ) : (
            <section className="video-generation-layout">
              <div className="video-card video-generation-card">
                <div className="video-card-heading"><div><span>GENERATIVE VIDEO · OPTIONAL GPU</span><strong>Move one project photograph</strong></div><Sparkles size={16} /></div>
                <div className="video-generation-warning" role="note"><ShieldAlert size={18} /><span>Generative motion can alter architecture, plant shapes, boundaries, or geometry. Exact preservation cannot be guaranteed. Every result remains private and needs human review.</span></div>
                {!capabilities?.generationConfigured && <div className="video-availability" role="status"><AlertCircle size={15} /><span>Image-to-video is disabled until a Wan-compatible provider is configured on the separate worker. No GPU job or credits are started by this screen.</span></div>}
                <div className="video-generation-fields">
                  <label>Approved project photograph
                    <select value={generationSelection} onChange={(event) => setGenerationSelection(event.target.value)}>
                      {images.map((image) => <option key={`${image.sourceType}:${image.id}`} value={`${image.sourceType}:${image.id}`}>{image.name} · {image.isApproved ? "approved edit" : "original"}</option>)}
                    </select>
                  </label>
                  <div className="video-generation-source">
                    {selectedImage ? <img src={selectedImage.imageUrl} alt={`Generation source ${selectedImage.name}`} /> : <div className="video-preview-empty"><ImagePlus size={20} /><span>No photo available for generation.</span></div>}
                  </div>
                  <label>Motion direction<select value={motion} onChange={(event) => setMotion(event.target.value as VideoGenerationSettings["motion"])}>
                    <option value="slow-reveal">Slow cinematic reveal</option>
                    <option value="gentle-pan">Subtle camera pan</option>
                    <option value="foliage-water">Gentle foliage / water movement</option>
                  </select></label>
                  <label>Duration<select value={generationDuration} onChange={(event) => setGenerationDuration(Number(event.target.value) as 3 | 4 | 5)}><option value={3}>3 seconds</option><option value={4}>4 seconds</option><option value={5}>5 seconds</option></select></label>
                  <label>Additional direction (optional)<textarea value={generationPrompt} onChange={(event) => setGenerationPrompt(event.target.value)} maxLength={1000} rows={3} placeholder="Keep the camera nearly still and reveal the courtyard slowly." /></label>
                  <button type="button" className="button button-primary" disabled={!capabilities?.generationConfigured || !selectedImage || busy} onClick={() => void submitGeneration()}>
                    {busy ? <LoaderCircle className="spin" size={15} /> : <Sparkles size={15} />}Generate review clip
                  </button>
                  {capabilities?.generationModel && <small>Configured model adapter: {capabilities.generationModel}. Review the exported result carefully.</small>}
                </div>
              </div>
            </section>
          )}

          <section className="video-jobs-section" aria-labelledby="video-jobs-title">
            <div className="video-card-heading"><div><span>BACKGROUND WORK</span><strong id="video-jobs-title">Video jobs</strong></div><span>{jobs.length}</span></div>
            {projectJobs.length ? <div className="video-job-list">
              {projectJobs.map((job) => <article className="video-job-card" key={job.id}>
                <div className="video-job-top">
                  <div><strong>{job.type === "render" ? "Footage edit" : "AI image-to-video"}</strong><span>{job.projectName} · {new Date(job.createdAt).toLocaleString()}</span></div>
                  <span className={`video-job-status status-${job.status}`}>{job.status}{job.type === "image-to-video" && job.status === "completed" ? ` · ${job.reviewStatus}` : ""}</span>
                </div>
                {(job.status === "queued" || job.status === "running") && <div className="video-progress-track" role="progressbar" aria-valuenow={job.progress} aria-valuemin={0} aria-valuemax={100}><span style={{ width: `${job.progress}%` }} /></div>}
                {job.status === "failed" && job.errorMessage && <p className="video-job-error">{job.errorMessage}</p>}
                {job.status === "completed" && job.resultUrl && <div className="video-job-result">
                  <video src={job.resultUrl} controls playsInline preload="metadata" />
                  <div>
                    <a className="button button-secondary" href={job.resultUrl} download><Download size={13} />Download MP4</a>
                    {job.type === "image-to-video" && <span className="video-review-label"><BadgeCheck size={13} />Human review: {job.reviewStatus}</span>}
                    {job.modelName && <small>{job.modelName}{job.modelVersion ? ` · ${job.modelVersion}` : ""}</small>}
                  </div>
                </div>}
                {job.status === "completed" && <div className="video-job-review-actions">
                  <button type="button" className="button button-secondary" disabled={job.reviewStatus === "approved"} onClick={() => void reviewJob(job.id, "approved")}><BadgeCheck size={13} />Approve</button>
                  <button type="button" className="button button-quiet" disabled={job.reviewStatus === "rejected"} onClick={() => void reviewJob(job.id, "rejected")}>Reject</button>
                </div>}
                <div className="video-job-actions">
                  {job.status === "failed" && <button type="button" className="button button-secondary" disabled={busy} onClick={() => void retryJob(job)}><RotateCw size={13} />Retry</button>}
                  <button type="button" className="video-job-log-toggle" onClick={() => void loadLogs(job.id)}>View job log</button>
                </div>
                {jobLogs[job.id] && <ul className="video-job-logs">{jobLogs[job.id].map((entry) => <li key={entry.id}><span>{new Date(entry.createdAt).toLocaleTimeString()}</span>{entry.message}</li>)}</ul>}
              </article>)}
            </div> : <div className="video-empty"><Clapperboard size={20} /><strong>No video jobs yet</strong><span>Renders and generation are only submitted when you choose to start them.</span></div>}
          </section>
        </>
      )}
    </section>
  );
}

function RangeSetting({
  label, min, max, step, value, onChange,
}: {
  label: string;
  min: number;
  max: number;
  step: number;
  value: number;
  onChange: (value: number) => void;
}) {
  return <label className="video-range-setting"><span>{label}<output>{value.toFixed(2)}</output></span><input type="range" min={min} max={max} step={step} value={value} onChange={(event) => onChange(Number(event.target.value))} /></label>;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDuration(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}
