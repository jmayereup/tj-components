import stylesText from './styles.css?inline';
import templateHtml from './template.html?raw';
import { config, resolveComponentParams } from '../tj-config.js';
import { getBestVoice, shouldShowAudioControls, startAudioRecording, getAndroidIntentLink } from '../audio-utils.js';

class TjReader extends HTMLElement {
  get code() {
    return resolveComponentParams(this).teacherCode;
  }

  set code(value) {
    if (value !== null && value !== undefined) {
      this.setAttribute('code', value);
    } else {
      this.removeAttribute('code');
    }
  }

  getLanguageName(localeStr) {
    if (!localeStr) return localeStr || '';
    try {
      const dn = new Intl.DisplayNames(['en'], { type: 'language' });
      return dn.of(localeStr.split(/[-_]/)[0]);
    } catch(e) {
      return localeStr;
    }
  }

  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this.shadowRoot.innerHTML = `
      <style>${stylesText}</style>
      ${templateHtml}
    `;

    this.data = [];
    this.studentInfo = { nickname: '', number: '', homeroom: '', teacherCode: '' };
    this.submissionUrl = '';
    this.isSubmitting = false;
    this.hasSubmitted = false;
    this.score = 0;
    this.answeredCount = 0;

    // Playback state
    this.isPlayingAll = false;
    this.playbackIndex = 0;
    this.isPaused = false;
    this.playbackUtterance = null;

    const storedSpeed = parseFloat(localStorage.getItem("tj-reader-speed"));
    this.playbackSpeed = isNaN(storedSpeed) ? 0.7 : storedSpeed;

    this.isAutoplay = true;
    this.unscrambleData = [];
    this.currentUnscrambleIndex = 0;
    this.unscrambleScore = 0;
    this.userUnscrambledWords = [];

    // Memory Matching activity state
    this.memoryGameData = [];
    this.flippedCards = [];
    this.matchedPairsCount = 0;
    this.matchingGamesCompleted = 0;
    this.isCheckingMatch = false;
    this.isSwapped = false;
    this.selectedVoiceName = null;

    // Recording state
    this.recordedBlobs = new Map(); // index -> Blob
    this.recordedSentences = new Set(); // indices of valid recordings
    this.completedIndices = new Set(); // indices of correct translations
    this.unscrambleCompleted = false;
    this.memoryCompleted = false;
    this.unscrambleTotal = 0;
    this.memoryTotal = 0;
    this.isRecordingLine = null; // null or index
    this.mediaRecorder = null;
    this.recordingStartTime = 0;
    this.isPlayingRecording = null; // null or index

    // Bind event listeners
    this.shadowRoot.querySelector('.generate-btn').onclick = () => this.generateReport();
    this.shadowRoot.querySelector('#play-pause-btn').onclick = () => this.toggleFullPlayback();
    this.shadowRoot.querySelector('#stop-btn').onclick = () => this.stopFullPlayback();
    this.shadowRoot.querySelector('#voice-btn').onclick = () => this._showVoiceOverlay();
    this.shadowRoot.querySelector('.close-voice-btn').onclick = () => this._hideVoiceOverlay();
    this.shadowRoot.querySelector('.voice-overlay').onclick = (e) => {
      if (e.target.classList.contains('voice-overlay')) this._hideVoiceOverlay();
    };

    this.shadowRoot.querySelector('.lang-btn-original').onclick = () => {
      if (this.isSwapped) this.swapLanguages();
    };
    this.shadowRoot.querySelector('.lang-btn-translation').onclick = () => {
      if (!this.isSwapped) this.swapLanguages();
    };

    const autoplayCheckbox = this.shadowRoot.querySelector('#autoplay-checkbox');
    autoplayCheckbox.onchange = (e) => {
      this.isAutoplay = e.target.checked;
    };

    // Playback Speed control
    const speedSelect = this.shadowRoot.querySelector('#speed-select');
    if (speedSelect) {
      speedSelect.value = this.playbackSpeed.toString();
      speedSelect.onchange = (e) => {
        this.playbackSpeed = parseFloat(e.target.value);
        localStorage.setItem("tj-reader-speed", e.target.value);
      };
    }
  }

  connectedCallback() {
    const resolved = resolveComponentParams(this);
    this.submissionUrl = resolved.submissionUrl;

    // Use setTimeout to ensure children (JSON content) are parsed by the browser
    requestAnimationFrame(async () => {
      await this.loadData();
      this.checkBrowserSupport();

      // Ensure voices are loaded (Chrome/Edge can be async)
      if (window.speechSynthesis && window.speechSynthesis.onvoiceschanged !== undefined) {
        window.speechSynthesis.onvoiceschanged = () => {
          this._updateVoiceList();
        };
      }
      // Also try immediately and after short delays (mobile often needs this)
      this._updateVoiceList();
      setTimeout(() => this._updateVoiceList(), 500);
      setTimeout(() => this._updateVoiceList(), 1500);
    });
  }

  async loadData() {
    try {
      const resolved = resolveComponentParams(this);
      this.submissionUrl = resolved.submissionUrl;

      let jsonText = '';

      // 1. Property
      if (this.config) {
        if (typeof this.config === 'object') {
            this._processParsedData(this.config);
            return;
        } else {
            jsonText = String(this.config);
        }
      }
      // 2. Attribute
      else if (this.hasAttribute('config')) {
          jsonText = this.getAttribute('config');
      }
      // 3. Remote URL (url or src parameter/attribute)
      else if (resolved.dataUrl) {
          try {
              const res = await fetch(resolved.dataUrl);
              const data = await res.json();
              this._processParsedData(data);
              return;
          } catch (e) {
              console.error('Failed to fetch data from dataUrl for tj-reader', e);
          }
      }
      // 4. Default: Text Content (saved from connect)
      else if (!this.rawJson) {
          this.rawJson = this.innerHTML.trim();
          this.innerHTML = '';
          jsonText = this.rawJson;
      } else {
          jsonText = this.rawJson;
      }

      if (jsonText) {
        // Pre-process: escape literal newlines inside JSON strings
        const sanitized = jsonText.replace(/"((?:\\.|[^"\\])*)"/gs, (match, p1) => {
          return '"' + p1.replace(/\n/g, '\\n').replace(/\r/g, '\\r') + '"';
        });

        const data = JSON.parse(sanitized);
        this._processParsedData(data);
      }
    } catch (e) {
      console.error('Failed to parse JSON data for lbl-reader', e);
      this.shadowRoot.innerHTML = `<div class="error">Error loading data. Check console.</div>`;
    }
  }

  _processParsedData(data) {
    this.data = (Array.isArray(data) ? data : [data]).map(item => {
      const options = [...item.translationOptions];
      const correctWord = item.translationOptions[item.correctTranslationIndex];
      // Shuffle options
      for (let i = options.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [options[i], options[j]] = [options[j], options[i]];
      }

      const words = item.original.split(/\s+/);
      const start = item.highlightIndex;
      const end = item.highlightIndexEnd !== undefined ? item.highlightIndexEnd : start;
      const originalWord = words.slice(start, end + 1).join(' ').replace(/[.,!?;:]/g, '');

      return {
        ...item,
        highlightIndexEnd: end,
        shuffledOptions: options,
        newCorrectIndex: options.indexOf(correctWord),
        originalWord: originalWord,
        translationWord: correctWord
      };
    });
    this.matchingGamesCompleted = 0;
    this.render();
  }

  displayAllLines() {
    const container = this.shadowRoot.querySelector('.story-container');
    container.innerHTML = '';

    // Initialize score from completed indices
    this.score = this.completedIndices.size;
    this.answeredCount = this.completedIndices.size;

    const langOrg = this.getAttribute('lang-original') || 'en';
    const langTrans = this.getAttribute('lang-translation') || 'th';

    this.data.forEach((lineData, index) => {
      const card = document.createElement('div');
      card.classList.add('card');
      card.dataset.index = index;

      const header = document.createElement('div');
      header.classList.add('card-header');

      const originalText = document.createElement('div');
      originalText.classList.add('original-text');

      const isThaiOrg = langOrg.split(/[-_]/)[0].toLowerCase() === 'th';
      if (isThaiOrg && typeof Intl !== 'undefined' && Intl.Segmenter) {
        const segmenter = new Intl.Segmenter('th', { granularity: 'word' });
        const segments = segmenter.segment(lineData.original);
        for (const segment of segments) {
          if (segment.isWordLike) {
            const span = document.createElement('span');
            span.textContent = segment.segment;
            span.classList.add('tts-word');
            span.onclick = (e) => {
              e.stopPropagation();
              if (this.isPlayingAll) this.stopFullPlayback();
              this._speak(segment.segment, langOrg);
            };
            originalText.appendChild(span);
          } else {
            originalText.appendChild(document.createTextNode(segment.segment));
          }
        }
      } else {
        lineData.original.split(' ').forEach((word, wIdx) => {
          const span = document.createElement('span');
          span.textContent = word + ' ';
          span.classList.add('tts-word');
          if (!this.isSwapped && wIdx >= lineData.highlightIndex && wIdx <= lineData.highlightIndexEnd) {
            span.classList.add('highlight');
          }
          span.onclick = (e) => {
            e.stopPropagation();
            if (this.isPlayingAll) this.stopFullPlayback();
            this._speak(word.replace(/[.,!?;:]/g, ''), langOrg);
          };
          originalText.appendChild(span);
        });
      }

      header.appendChild(originalText);
      card.appendChild(header);
      this.renderLineButtons(index, card);

      const fullTranslation = document.createElement('div');
      fullTranslation.classList.add('full-translation');

      const isThaiTrans = langTrans.split(/[-_]/)[0].toLowerCase() === 'th';
      if (isThaiTrans && typeof Intl !== 'undefined' && Intl.Segmenter) {
        const segmenter = new Intl.Segmenter('th', { granularity: 'word' });
        const segments = segmenter.segment(lineData.fullTranslation);
        for (const segment of segments) {
          if (segment.isWordLike) {
            const span = document.createElement('span');
            span.textContent = segment.segment;
            span.classList.add('tts-word');
            span.onclick = (e) => {
              e.stopPropagation();
              if (this.isPlayingAll) this.stopFullPlayback();
              this._speak(segment.segment, langTrans);
            };
            fullTranslation.appendChild(span);
          } else {
            fullTranslation.appendChild(document.createTextNode(segment.segment));
          }
        }
      } else {
        lineData.fullTranslation.split(' ').forEach((word, wIdx) => {
          const span = document.createElement('span');
          span.textContent = word + ' ';
          span.classList.add('tts-word');
          if (this.isSwapped && wIdx >= lineData.highlightIndex && wIdx <= lineData.highlightIndexEnd) {
            span.classList.add('highlight');
          }
          span.onclick = (e) => {
            e.stopPropagation();
            if (this.isPlayingAll) this.stopFullPlayback();
            this._speak(word.replace(/[.,!?;:]/g, ''), langTrans);
          };
          fullTranslation.appendChild(span);
        });
      }

      const translationOptions = document.createElement('div');
      translationOptions.classList.add('translation-options');

      const isCompleted = this.completedIndices.has(index);
      if (isCompleted) {
        card.classList.add('completed', 'answered');
      }

      lineData.shuffledOptions.forEach((word, oIdx) => {
        const btn = document.createElement('button');
        btn.textContent = word;
        btn.addEventListener('click', () => this.handleSelection(index, oIdx, lineData.newCorrectIndex, btn, card));
        if (isCompleted) {
          btn.disabled = true;
          if (oIdx !== lineData.newCorrectIndex) btn.style.opacity = '0.5';
          else btn.classList.add('success');
        }
        translationOptions.appendChild(btn);
      });

      card.appendChild(fullTranslation);
      card.appendChild(translationOptions);
      container.appendChild(card);
    });

    this.updateProgress();
  }

  _getBestVoice(lang) {
    return getBestVoice(window.speechSynthesis, lang);
  }

  _isMobile() {
    return /android|iphone|ipad|ipod/i.test(navigator.userAgent);
  }

  _updateVoiceList() {
    if (!window.speechSynthesis) return;
    const voices = window.speechSynthesis.getVoices();
    const voiceList = this.shadowRoot.querySelector('.voice-list');
    const voiceBtn = this.shadowRoot.querySelector('#voice-btn');
    if (!voiceList || !voiceBtn) return;

    const langOrg = this.getAttribute('lang-original') || 'en';
    const langPrefix = langOrg.split(/[-_]/)[0].toLowerCase();

    // Filter voices for this language
    let langVoices = voices.filter(v => v.lang.toLowerCase() === langOrg.toLowerCase());
    if (langVoices.length === 0) {
      langVoices = voices.filter(v => v.lang.split(/[-_]/)[0].toLowerCase() === langPrefix);
    }

    const speedControl = this.shadowRoot.querySelector('.tj-speed-control');
    if (langVoices.length === 0 || !this._shouldShowAudioControls()) {
      voiceBtn.style.display = 'none';
      if (speedControl) speedControl.style.display = 'none';
      return;
    }

    voiceBtn.style.display = 'flex';
    if (speedControl) speedControl.style.display = 'inline-flex';

    voiceList.innerHTML = '';
    const bestVoice = this._getBestVoice(langOrg);

    // If no voice is selected yet, use best voice
    if (!this.selectedVoiceName && bestVoice) {
      this.selectedVoiceName = bestVoice.name;
    }

    langVoices.sort((a, b) => a.name.localeCompare(b.name));

    langVoices.forEach(voice => {
      const btn = document.createElement('button');
      btn.classList.add('voice-option-btn');
      if (this.selectedVoiceName === voice.name) {
        btn.classList.add('active');
      }

      const nameSpan = document.createElement('span');
      nameSpan.textContent = voice.name;
      btn.appendChild(nameSpan);

      if (bestVoice && voice.name === bestVoice.name) {
        const badge = document.createElement('span');
        badge.classList.add('badge');
        badge.textContent = 'Best';
        btn.appendChild(badge);
      }

      btn.onclick = () => {
        this.selectedVoiceName = voice.name;
        this._updateVoiceList();
        this._hideVoiceOverlay();
      };

      voiceList.appendChild(btn);
    });
  }

  _showVoiceOverlay() {
    const overlay = this.shadowRoot.querySelector('.voice-overlay');
    if (overlay) overlay.style.display = 'flex';
  }

  _hideVoiceOverlay() {
    const overlay = this.shadowRoot.querySelector('.voice-overlay');
    if (overlay) overlay.style.display = 'none';
  }

  _speak(text, lang, onEnd = null) {
    if (!window.speechSynthesis) {
      alert("Text-to-speech is not supported in this browser. Please try Chrome or Safari.");
      return;
    }
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(text);

    let voiceToUse = null;
    const langOrg = this.getAttribute('lang-original') || 'en';
    const langPrefix = lang.split(/[-_]/)[0].toLowerCase();
    const orgPrefix = langOrg.split(/[-_]/)[0].toLowerCase();

    // Only use selectedVoiceName if it's for the current original language
    if (this.selectedVoiceName && langPrefix === orgPrefix) {
      const voices = window.speechSynthesis.getVoices();
      voiceToUse = voices.find(v => v.name === this.selectedVoiceName);
    }

    if (!voiceToUse) {
      voiceToUse = this._getBestVoice(lang);
    }

    // Always set lang (critical for Android stability even when voice is set)
    utterance.lang = lang;

    if (voiceToUse) {
      utterance.voice = voiceToUse;
    }

    utterance.rate = this.playbackSpeed;
    if (onEnd) {
      utterance.onend = onEnd;
    }
    window.speechSynthesis.speak(utterance);
    return utterance;
  }

  toggleFullPlayback() {
    if (this.isPlayingAll) {
      if (this.isPaused) {
        this.resumeFullPlayback();
      } else {
        this.pauseFullPlayback();
      }
    } else {
      this.startFullPlayback();
    }
  }

  startFullPlayback() {
    this.isPlayingAll = true;
    this.isPaused = false;
    this.updatePlaybackUI();
    this.playLine(this.playbackIndex, true);
  }

  pauseFullPlayback() {
    this.isPaused = true;
    window.speechSynthesis.pause();
    this.updatePlaybackUI();
  }

  resumeFullPlayback() {
    this.isPaused = false;
    window.speechSynthesis.resume();
    this.updatePlaybackUI();
  }

  stopFullPlayback() {
    window.speechSynthesis.cancel();
    this.isPlayingAll = false;
    this.isPaused = false;
    this.playbackIndex = 0;
    this.clearPlaybackHighlights();
    this.updatePlaybackUI();
  }

  async startRecording(index) {
    if (this.isRecordingLine !== null) return;

    try {
      this.mediaRecorder = await startAudioRecording(
        (e) => {
          if (e.data.size > 0) {
            if (!this._audioChunks) this._audioChunks = [];
            this._audioChunks.push(e.data);
          }
        },
        (recordingMimeType) => {
          const blob = new Blob(this._audioChunks, { type: recordingMimeType });
          const duration = Date.now() - this.recordingStartTime;

          // Check if recording is long enough (e.g., > 600ms) to prevent "just clicking"
          if (duration > 600) {
            this.recordedBlobs.set(index, blob);
            this.recordedSentences.add(index);
          } else {
            console.warn('Recording too short to be counted.');
          }

          this.isRecordingLine = null;
          this._audioChunks = null;
          this.renderLineButtons(index);
        },
        1000
      );

      this.recordingStartTime = Date.now();
      this.isRecordingLine = index;
      this.renderLineButtons(index);
    } catch (err) {
      console.error('Error starting recording:', err);
      alert('Could not access microphone. Please check permissions.');
    }
  }

  stopRecording() {
    if (this.mediaRecorder && this.mediaRecorder.state === 'recording') {
      this.mediaRecorder.stop();
    }
  }

  playRecordedAudio(index) {
    const blob = this.recordedBlobs.get(index);
    if (!blob) return;

    // Reset any currently playing recording
    if (this.isPlayingRecording !== null) {
      // Logic to stop current recording if needed (simplified here)
    }

    const url = URL.createObjectURL(blob);
    const audio = new Audio(url);
    this.isPlayingRecording = index;
    this.renderLineButtons(index);

    audio.play();
    audio.onended = () => {
      this.isPlayingRecording = null;
      this.renderLineButtons(index);
      URL.revokeObjectURL(url);
    };
  }

  renderLineButtons(index, card = null) {
    if (!card) card = this.shadowRoot.querySelector(`.card[data-index="${index}"]`);
    if (!card) return;
    const header = card.querySelector('.card-header');

    // Find or create the button container
    let btnGroup = header.querySelector('.card-btn-group');
    if (!btnGroup) {
      btnGroup = document.createElement('div');
      btnGroup.classList.add('card-btn-group');
      header.appendChild(btnGroup);
    }

    btnGroup.innerHTML = '';

    // Original Play Button
    const playBtn = document.createElement('button');
    playBtn.innerHTML = `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>`;
    playBtn.classList.add('voice-btn');
    playBtn.title = "Play TTS";
    playBtn.onclick = () => {
      if (this.isPlayingAll) this.stopFullPlayback();
      this.playLine(index, false);
    };
    btnGroup.appendChild(playBtn);

    // Record Button
    const recordBtn = document.createElement('button');
    recordBtn.classList.add('record-btn');
    if (this.isRecordingLine === index) {
      recordBtn.classList.add('recording');
      recordBtn.innerHTML = `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><rect x="6" y="6" width="12" height="12"/></svg>`;
      recordBtn.onclick = () => this.stopRecording();
      recordBtn.title = "Stop Recording";
    } else {
      recordBtn.innerHTML = `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M12 14c1.66 0 3-1.34 3-3V5c0-1.66-1.34-3-3-3S9 3.34 9 5v6c0 1.66 1.34 3 3 3z"/><path d="M17 11c0 2.76-2.24 5-5 5s-5-2.24-5-5H5c0 3.53 2.61 6.43 6 6.92V21h2v-3.08c3.39-.49 6-3.39 6-6.92h-2z"/></svg>`;
      recordBtn.onclick = () => this.startRecording(index);
      recordBtn.title = "Record Voice";
    }
    btnGroup.appendChild(recordBtn);

    // Playback Recorded Button
    if (this.recordedBlobs.has(index) && this.isRecordingLine !== index) {
      const playRecordedBtn = document.createElement('button');
      if (this.isPlayingRecording === index) {
        playRecordedBtn.classList.add('play-recorded-btn', 'playing');
        playRecordedBtn.innerHTML = `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-1 14H9V8h2v8zm4 0h-2V8h2v8z"/></svg>`;
      } else {
        playRecordedBtn.classList.add('play-recorded-btn');
        playRecordedBtn.innerHTML = `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M10 16.5l6-4.5-6-4.5v9zM12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm0 18c-4.41 0-8-3.59-8-8s3.59-8 8-8 8 3.59 8 8-3.59 8-8 8z"/></svg>`;
      }
      playRecordedBtn.title = "Play Recording";
      playRecordedBtn.onclick = () => this.playRecordedAudio(index);
      btnGroup.appendChild(playRecordedBtn);
    }
  }

  playLine(index, continueNext = false) {
    if (index >= this.data.length) {
      if (continueNext) this.stopFullPlayback();
      return;
    }

    this.playbackIndex = index;
    const lineData = this.data[index];
    const langOrg = this.getAttribute('lang-original') || 'en';

    this.highlightCard(index);
    this.playbackUtterance = this._speak(lineData.original, langOrg, () => {
      if (continueNext && this.isPlayingAll && !this.isPaused) {
        this.playLine(index + 1, true);
      }
    });
  }

  highlightCard(index) {
    this.clearPlaybackHighlights();
    const cards = this.shadowRoot.querySelectorAll('.card');
    const activeCard = cards[index];
    if (activeCard) {
      activeCard.classList.add('playing');
      activeCard.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }

  clearPlaybackHighlights() {
    this.shadowRoot.querySelectorAll('.card').forEach(c => c.classList.remove('playing'));
  }

  updatePlaybackUI() {
    const playPauseBtn = this.shadowRoot.querySelector('#play-pause-btn');
    if (!playPauseBtn) return;

    if (!this.isPlayingAll) {
      playPauseBtn.innerHTML = `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M8 5v14l11-7z"/></svg> <span>All</span>`;
    } else if (this.isPaused) {
      playPauseBtn.innerHTML = `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M8 5v14l11-7z"/></svg> <span>Resume</span>`;
    } else {
      playPauseBtn.innerHTML = `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/></svg> <span>Pause</span>`;
    }

    const stopBtn = this.shadowRoot.querySelector('#stop-btn');
    if (stopBtn) {
      stopBtn.style.display = this.isPlayingAll ? 'flex' : 'none';
    }
  }

  _shouldShowAudioControls() {
    return shouldShowAudioControls(window.speechSynthesis);
  }

  _getAndroidIntentLink() {
    return getAndroidIntentLink();
  }

  checkBrowserSupport() {
    if (!this._shouldShowAudioControls()) {
      const overlay = this.shadowRoot.querySelector('.browser-prompt-overlay');
      if (overlay) {
        overlay.style.display = 'flex';

        const androidLink = this._getAndroidIntentLink();
        const actionBtn = this.shadowRoot.querySelector('.browser-action-btn');

        if (androidLink) {
          actionBtn.href = androidLink;
          actionBtn.textContent = 'Open in Chrome';
        } else {
          // Likely iOS in-app browser or no TTS support
          actionBtn.onclick = (e) => {
            if (!actionBtn.href || actionBtn.href === 'javascript:void(0)') {
              e.preventDefault();
              alert('Please open this page in Safari or Chrome for the best experience with audio features.');
            }
          };
          actionBtn.textContent = 'Use Safari / Chrome';
        }
      }
    }
  }

  handleSelection(cardIndex, selectedIndex, correctIndex, button, card) {
    if (card.classList.contains('answered')) return;

    const isCorrect = selectedIndex === correctIndex;
    if (isCorrect) {
      card.classList.add('answered');
      this.answeredCount++;
      this.completedIndices.add(cardIndex); // Add this line

      if (!card.dataset.hadError) {
        this.score++;
      }

      button.classList.add('success');
      card.classList.add('completed');
      card.classList.remove('failed');

      const buttons = card.querySelectorAll('.translation-options button');
      buttons.forEach(b => {
        b.disabled = true;
        if (b !== button) b.style.opacity = '0.5';
      });

      this.updateProgress();

      const nextCard = card.nextElementSibling;
      if (nextCard && !nextCard.classList.contains('finish-container')) {
        setTimeout(() => {
          nextCard.scrollIntoView({ behavior: 'smooth', block: 'center' });
          if (this.isAutoplay) {
            this.playLine(cardIndex + 1, false);
          }
        }, 600);
      } else {
        // Last card correctly answered
        setTimeout(() => {
          this.clearPlaybackHighlights();
          const finishBtn = this.shadowRoot.querySelector('.finish-btn');
          if (finishBtn) {
            finishBtn.scrollIntoView({ behavior: 'smooth', block: 'center' });
          }
        }, 600);
      }
    } else {
      button.classList.add('error');
      button.disabled = true;
      card.classList.add('failed');
      card.dataset.hadError = "true";
    }
  }

  updateProgress() {
    const progressText = this.shadowRoot.querySelector('.progress-text');
    if (progressText) {
      // Consistently show story progress (lines read)
      progressText.textContent = `${this.score} / ${this.data.length}`;
    }
  }

  startUnscrambleActivity(shouldScroll = true) {
    this.shadowRoot.querySelector('#scramble-section').style.display = 'block';
    this.unscrambleData = [];
    this.currentUnscrambleIndex = 0;
    this.unscrambleScore = 0;
    this.userUnscrambledWords = [];
    // Filter out sentences that have been used too many times if possible
    if (!this.unscrambleUsedSentences) {
      this.unscrambleUsedSentences = new Set();
    }

    let availableIndices = String.keys ? Object.keys(this.data) : Array.from(this.data.keys());
    availableIndices = availableIndices.map(i => parseInt(i));

    const unusedIndices = availableIndices.filter(i => !this.unscrambleUsedSentences.has(i));

    let selectedIndices = [];
    if (unusedIndices.length >= 5) {
      // We have enough unused sentences
      selectedIndices = unusedIndices.sort(() => 0.5 - Math.random()).slice(0, 5);
    } else {
      // Not enough unused, take all unused and fill the rest with random ones
      selectedIndices = [...unusedIndices];
      const remainingNeeded = 5 - selectedIndices.length;
      const otherIndices = availableIndices.filter(i => !unusedIndices.includes(i))
        .sort(() => 0.5 - Math.random());
      selectedIndices = selectedIndices.concat(otherIndices.slice(0, remainingNeeded));
    }

    // Mark as used
    selectedIndices.forEach(i => this.unscrambleUsedSentences.add(i));

    // If we've used all sentences, reset the set for the next round (so we don't get stuck)
    if (this.unscrambleUsedSentences.size >= this.data.length) {
      this.unscrambleUsedSentences.clear();
      // But keep the current ones as "used" so we don't repeat them immediately in the next round of re-fills
      selectedIndices.forEach(i => this.unscrambleUsedSentences.add(i));
    }

    this.unscrambleData = selectedIndices.map(idx => {
      const item = this.data[idx];
      const words = item.original.split(/\s+/).filter(w => w.length > 0);
      const shuffledWords = [...words].sort(() => 0.5 - Math.random());
      return {
        ...item,
        correctWords: words,
        shuffledWords: shuffledWords
      };
    });
    this.unscrambleTotal = this.unscrambleData.length;

    this.currentUnscrambleIndex = 0;
    this.unscrambleScore = 0;
    this.userUnscrambledWords = [];

    const langOrg = this.getAttribute('lang-original') || 'en';
    if (langOrg === 'th') {
      this.startMemoryGame();
      return;
    }

    this.renderUnscrambleChallenge(shouldScroll);
    this.updateProgress();
  }


  renderUnscrambleChallenge(shouldScroll = true) {
    const container = this.shadowRoot.querySelector('.scramble-container');
    container.innerHTML = '';

    const challenge = this.unscrambleData[this.currentUnscrambleIndex];

    const unscrambleCard = document.createElement('div');
    unscrambleCard.classList.add('card', 'unscramble-card');

    const title = document.createElement('h3');
    title.innerHTML = `Unscramble the Sentence <span style="font-size: 0.8em; color: #64748b; font-weight: normal; margin-left: 0.5em; white-space: nowrap;">(${this.currentUnscrambleIndex + 1} / ${this.unscrambleTotal})</span>`;
    unscrambleCard.appendChild(title);

    const langOrg = this.getAttribute('lang-original') || 'en';
    const playBtn = document.createElement('button');
    playBtn.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>`;
    playBtn.classList.add('voice-btn');
    playBtn.style.margin = "0 auto 1em auto";
    playBtn.onclick = () => {
      this._speak(challenge.original, langOrg);
    };
    unscrambleCard.appendChild(playBtn);

    const translation = document.createElement('div');
    translation.classList.add('full-translation');
    translation.style.fontSize = "1.2em";
    translation.textContent = challenge.fullTranslation;
    translation.setAttribute('lang', this.getAttribute('lang-translation') || 'th');
    unscrambleCard.appendChild(translation);

    const resultArea = document.createElement('div');
    resultArea.classList.add('unscramble-result');
    resultArea.setAttribute('lang', langOrg);
    unscrambleCard.appendChild(resultArea);

    const poolArea = document.createElement('div');
    poolArea.classList.add('unscramble-pool');
    poolArea.setAttribute('lang', langOrg);
    unscrambleCard.appendChild(poolArea);

    const updateUI = () => {
      resultArea.innerHTML = '';
      this.userUnscrambledWords.forEach((word, idx) => {
        const btn = document.createElement('button');
        btn.textContent = word;
        btn.onclick = () => {
          this.userUnscrambledWords.splice(idx, 1);
          updateUI();
        };
        resultArea.appendChild(btn);
      });

      poolArea.innerHTML = '';
      challenge.shuffledWords.forEach((word, idx) => {
        // Only show if not already picked (simplified: count occurrences)
        const pickedCount = this.userUnscrambledWords.filter(w => w === word).length;
        const totalCount = challenge.shuffledWords.filter(w => w === word).length;

        if (pickedCount < totalCount) {
          const btn = document.createElement('button');
          btn.textContent = word;
          btn.onclick = () => {
            this.userUnscrambledWords.push(word);
            updateUI();
          };
          poolArea.appendChild(btn);
        }
      });
    };

    updateUI();

    const actions = document.createElement('div');
    actions.classList.add('unscramble-actions');

    const skipBtn = document.createElement('button');
    skipBtn.textContent = 'Skip';
    skipBtn.style.opacity = "0.7";
    skipBtn.onclick = () => {
      this.currentUnscrambleIndex++;
      this.userUnscrambledWords = [];
      if (this.currentUnscrambleIndex < this.unscrambleData.length) {
        this.renderUnscrambleChallenge();
        this.updateProgress();
      } else {
        this.renderUnscrambleCompletion();
      }
    };

    const checkBtn = document.createElement('button');
    checkBtn.textContent = 'Check';
    checkBtn.classList.add('finish-btn');
    checkBtn.style.padding = "0.8em 2em";
    checkBtn.onclick = () => {
      const isCorrect = this.userUnscrambledWords.join(' ') === challenge.correctWords.join(' ');
      if (isCorrect) {
        this.unscrambleScore++;
        checkBtn.textContent = 'Correct! Next';
        checkBtn.classList.add('success');
        checkBtn.onclick = () => {
          this.currentUnscrambleIndex++;
          this.userUnscrambledWords = [];
          if (this.currentUnscrambleIndex < this.unscrambleData.length) {
            this.renderUnscrambleChallenge();
            this.updateProgress();
          } else {
            this.renderUnscrambleCompletion();
          }
        };
      } else {
        checkBtn.classList.add('error');
        setTimeout(() => checkBtn.classList.remove('error'), 500);
      }
    };

    const resetBtn = document.createElement('button');
    resetBtn.textContent = 'Reset';
    resetBtn.onclick = () => {
      this.userUnscrambledWords = [];
      updateUI();
    };

    actions.appendChild(resetBtn);
    actions.appendChild(skipBtn);
    actions.appendChild(checkBtn);
    unscrambleCard.appendChild(actions);

    container.appendChild(unscrambleCard);
    if (shouldScroll) {
      unscrambleCard.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }

  startMemoryGame(shouldScroll = true) {
    this.shadowRoot.querySelector('#memory-section').style.display = 'block';
    this.matchingGamesCompleted++;
    this.matchedPairsCount = 0;
    this.flippedCards = [];
    this.isCheckingMatch = false;

    // Collect all unique word pairs from data
    const allPairs = this.data.map(item => ({
      original: item.originalWord,
      translation: item.translationWord
    }));

    // Pick 6 random unique pairs
    const uniquePairs = [];
    const usedIndices = new Set();
    while (uniquePairs.length < 6 && usedIndices.size < allPairs.length) {
      const idx = Math.floor(Math.random() * allPairs.length);
      if (!usedIndices.has(idx)) {
        uniquePairs.push(allPairs[idx]);
        usedIndices.add(idx);
      }
    }

    // Prepare cards: 2 for each pair
    const cards = [];
    uniquePairs.forEach((pair, index) => {
      cards.push({ id: index, type: 'original', text: pair.original, lang: this.getAttribute('lang-original') || 'en' });
      cards.push({ id: index, type: 'translation', text: pair.translation, lang: this.getAttribute('lang-translation') || 'th' });
    });

    // Shuffle cards
    this.memoryGameData = cards.sort(() => 0.5 - Math.random());
    this.memoryTotal = this.memoryGameData.length / 2;

    this.renderMemoryGameUI();
    this.updateProgress();
  }

  renderUnscrambleCompletion() {
    const container = this.shadowRoot.querySelector('.scramble-container');
    if (container) {
      container.innerHTML = `
        <div class="card unscramble-card" style="text-align: center; border-color: #22c55e; background: #f0fdf4;">
          <h3 style="color: #16a34a;">Unscramble Complete!</h3>
          <p>You scored ${this.unscrambleScore} / ${this.unscrambleTotal}</p>
          <div style="display: flex; gap: 1em; justify-content: center; margin-top: 1em;">
            <button class="control-btn" id="scramble-again-btn">Try Again (Different Sentences)</button>
          </div>
        </div>
      `;

      container.querySelector('#scramble-again-btn').onclick = () => {
        this.startUnscrambleActivity();
      };
    }

    this.unscrambleCompleted = true;
  }

  renderMemoryGameUI() {
    const container = this.shadowRoot.querySelector('.memory-container');
    container.innerHTML = '';

    const gameHeader = document.createElement('div');
    gameHeader.classList.add('memory-game-header');
    gameHeader.innerHTML = `
      <h3>Memory Matching Game</h3>
      <p>Match the word with its translation!</p>
    `;
    container.appendChild(gameHeader);

    const grid = document.createElement('div');
    grid.classList.add('memory-grid');

    this.memoryGameData.forEach((cardData, idx) => {
      const card = document.createElement('div');
      card.classList.add('memory-card');
      card.dataset.index = idx;
      card.innerHTML = `
        <div class="memory-card-inner">
          <div class="memory-card-front">?</div>
          <div class="memory-card-back" lang="${cardData.lang}">${cardData.text}</div>
        </div>
      `;
      card.onclick = () => this.handleMemoryCardFlip(card, cardData);
      grid.appendChild(card);
    });

    container.appendChild(grid);

    const gameActions = document.createElement('div');
    gameActions.classList.add('memory-game-actions');

    const playAgainBtn = document.createElement('button');
    playAgainBtn.textContent = 'Play Again (New Words)';
    playAgainBtn.onclick = () => this.startMemoryGame();
    gameActions.appendChild(playAgainBtn);

    container.appendChild(gameActions);

    const mainFinishContainer = this.shadowRoot.querySelector('.finish-container');
    mainFinishContainer.style.display = 'block';
    mainFinishContainer.querySelector('.finish-btn').onclick = () => this.showFinalForm();
  }

  handleMemoryCardFlip(cardElement, cardData) {
    if (this.isCheckingMatch || cardElement.classList.contains('flipped') || cardElement.classList.contains('matched')) {
      return;
    }

    this._speak(cardData.text, cardData.lang);
    cardElement.classList.add('flipped');
    this.flippedCards.push({ element: cardElement, data: cardData });

    if (this.flippedCards.length === 2) {
      this.isCheckingMatch = true;
      const [card1, card2] = this.flippedCards;

      if (card1.data.id === card2.data.id) {
        // Match!
        setTimeout(() => {
          card1.element.classList.add('matched');
          card2.element.classList.add('matched');
          this.matchedPairsCount++;
          this.flippedCards = [];
          this.isCheckingMatch = false;
          this.updateProgress();

          if (this.matchedPairsCount === (this.memoryGameData.length / 2)) {
            // Game Won!
            this.memoryCompleted = true;
          }
        }, 600);
      } else {
        // No match
        setTimeout(() => {
          card1.element.classList.remove('flipped');
          card2.element.classList.remove('flipped');
          this.flippedCards = [];
          this.isCheckingMatch = false;
        }, 1200);
      }
    }
  }

  showFinalForm() {
    const stickyBar = this.shadowRoot.querySelector('.sticky-bar');
    if (stickyBar) stickyBar.style.display = 'none';

    const formOverlay = this.shadowRoot.querySelector('.form-overlay');
    formOverlay.style.display = 'flex';

    const nicknameInput = this.shadowRoot.querySelector('#nickname');
    const numberInput = this.shadowRoot.querySelector('#student-number');

    if (this.studentInfo.nickname) {
      nicknameInput.value = this.studentInfo.nickname;
      nicknameInput.disabled = true;
      numberInput.value = this.studentInfo.number;
      numberInput.disabled = true;

      // Fix: Automatically regenerate report with latest scores
      this.generateReport();
    } else {
      // Ensure initial form is shown if no student info yet
      this.shadowRoot.querySelector('.initial-form').style.display = 'block';
      this.shadowRoot.querySelector('.report-area').innerHTML = '';
    }
  }

  generateReport() {
    const nickname = this.shadowRoot.querySelector('#nickname').value.trim();
    const number = this.shadowRoot.querySelector('#student-number').value.trim();
    const homeroom = this.shadowRoot.querySelector('#homeroom').value.trim();

    if (!nickname || !number) {
      alert('Please enter both nickname and student number.');
      return;
    }

    this.studentInfo = { ...this.studentInfo, nickname, number, homeroom };
    const storyTitle = this.getAttribute('story-title') || 'Story Practice';
    const timestamp = new Date().toLocaleString();

    // Calculate weighted percentage scores
    const selectionRatio = this.data.length > 0 ? this.score / this.data.length : 0;
    const recordingRatio = this.data.length > 0 ? this.recordedSentences.size / this.data.length : 0;

    const unscrambleTotal = this.unscrambleData.length || this.unscrambleTotal;
    const scrambleRatio = unscrambleTotal > 0 ? this.unscrambleScore / unscrambleTotal : 0;

    const memoryTotal = (this.memoryGameData.length / 2) || this.memoryTotal;
    const memoryRatio = memoryTotal > 0 ? (this.matchedPairsCount / memoryTotal) : 0;

    let weightSelection = 85;
    let weightScramble = 10;
    let weightMemory = 5;

    // Handle skipped Unscramble activity (e.g. for Thai)
    if (this.unscrambleData.length === 0) {
      weightSelection += weightScramble;
      weightScramble = 0;
    }

    const totalScoreNoRec = (selectionRatio * weightSelection) + (scrambleRatio * weightScramble) + (memoryRatio * weightMemory);
    const totalScoreWithRec = (selectionRatio * (weightSelection / 2)) + (recordingRatio * (weightSelection / 2)) + (scrambleRatio * weightScramble) + (memoryRatio * weightMemory);

    const reportArea = this.shadowRoot.querySelector('.report-area');
    const emoji = totalScoreNoRec >= 80 ? '🏆' : totalScoreNoRec >= 50 ? '⭐' : '💪';
    const feedback = totalScoreNoRec >= 80 ? 'Excellent!' : totalScoreNoRec >= 50 ? 'Good effort!' : 'Keep practicing!';

    reportArea.innerHTML = `
      <div class="rc-header">
          <div class="rc-icon">📄</div>
          <div class="rc-title">${storyTitle}</div>
          <div class="rc-subtitle">Report Card</div>
      </div>
      <div class="rc-student">
          <span class="rc-label">Student</span>
          <span class="rc-value">${nickname} <span class="rc-number">(${number}) ${homeroom ? `- ${homeroom}` : ''}</span></span>
      </div>
      <div class="rc-score-row">
          <div class="rc-score-circle">
              <div class="rc-score-val">${Math.round(totalScoreNoRec)}%</div>
              <div class="rc-score-pct">Overall</div>
          </div>
          <div class="rc-score-label">${emoji} ${feedback}</div>
      </div>
      <div class="rc-bar-track" style="margin: 0 0 16px 0;"><div class="rc-bar-fill" style="width:${totalScoreNoRec}%"></div></div>
      <div class="rc-details">
          <div class="rc-detail-row"><span>Translation Score</span><span>${this.score} / ${this.data.length}</span></div>
          <div class="rc-detail-row"><span>Sentences Recorded</span><span>${this.recordedSentences.size} / ${this.data.length}</span></div>
          ${unscrambleTotal > 0 ? `<div class="rc-detail-row"><span>Unscramble Score</span><span>${this.unscrambleScore} / ${unscrambleTotal}</span></div>` : ''}
          <div class="rc-detail-row"><span>Matching Pairs</span><span>${this.matchedPairsCount} / ${memoryTotal}</span></div>
          <div class="rc-detail-row"><span>Completed On</span><span>${timestamp}</span></div>
      </div>
        ${this.submissionUrl ? `
      <div class="rc-submission-box">
          <p class="rc-submission-header">Submission (Optional)</p>
          <input type="text" id="report-teacher-code" class="rc-teacher-code-input" placeholder="Enter Submit Code" value="${this.studentInfo.teacherCode || ''}">
          <p class="rc-help-text">Enter the submit code to submit, or take a screenshot of this page.</p>
      </div>
      ` : `
      <div class="rc-submission-box" style="background: rgba(37, 99, 235, 0.05); border: 1px dashed var(--tj-card-border); text-align: center; padding: 12px; border-radius: 8px;">
          <p style="margin: 0; font-weight: 600; font-size: 0.9em; color: var(--tj-text-main);">📸 Take a screenshot of this page to show your teacher. / แคปหน้าจอนี้ส่งให้ครูผู้สอน</p>
      </div>
      `}
      <div class="rc-actions" style="margin-top: 16px;">
          ${this.submissionUrl ? `<button class="rc-submit-btn" id="submit-score-btn">Submit Score Online</button>` : ''}
          <button class="rc-secondary-btn return-btn">Return to Story</button>
          <button class="reset-all-btn" style="background: var(--tj-error-color); color: white; border: none; padding: 10px; border-radius: 8px; cursor: pointer; font-size: 0.85em; margin-top: 8px;">Reset All Progress</button>
      </div>
    `;

    // Display individual recordings for spot checking
    if (this.recordedBlobs.size > 0) {
      const recordingsSection = document.createElement('div');
      recordingsSection.classList.add('recordings-section');

      const sectionTitle = document.createElement('h4');
      sectionTitle.innerHTML = `<svg viewBox="0 0 24 24" width="18" height="18" fill="#2563eb"><path d="M12 14c1.66 0 3-1.34 3-3V5c0-1.66-1.34-3-3-3S9 3.34 9 5v6c0 1.66 1.34 3 3 3z"/><path d="M17 11c0 2.76-2.24 5-5 5s-5-2.24-5-5H5c0 3.53 2.61 6.43 6 6.92V21h2v-3.08c3.39-.49 6-3.39 6-6.92h-2z"/></svg> Student Recordings`;
      recordingsSection.appendChild(sectionTitle);

      const recordingsList = document.createElement('div');
      recordingsList.classList.add('recordings-list');

      // Sort recordings by index so they appear in story order
      const sortedIndices = Array.from(this.recordedBlobs.keys()).sort((a, b) => a - b);

      sortedIndices.forEach(idx => {
        const lineData = this.data[idx];
        const item = document.createElement('div');
        item.classList.add('recording-item');

        const playBtn = document.createElement('button');
        playBtn.classList.add('recording-play-btn');
        playBtn.innerHTML = `<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>`;
        playBtn.title = "Play Recording";
        playBtn.onclick = () => this.playRecordedAudio(idx);

        const text = document.createElement('div');
        text.classList.add('recording-text');
        text.textContent = lineData.original;

        item.appendChild(playBtn);
        item.appendChild(text);
        recordingsList.appendChild(item);
      });

      recordingsSection.appendChild(recordingsList);
      reportArea.appendChild(recordingsSection);
    }

    this.shadowRoot.querySelector('.initial-form').style.display = 'none';

    reportArea.querySelector('.return-btn').onclick = () => {
      this.shadowRoot.querySelector('.form-overlay').style.display = 'none';
      const stickyBar = this.shadowRoot.querySelector('.sticky-bar');
      if (stickyBar) stickyBar.style.display = 'flex';
    };

    const submitBtn = reportArea.querySelector('#submit-score-btn');
    if (submitBtn) submitBtn.onclick = () => this._submitScore();

    reportArea.querySelector('.reset-all-btn').onclick = () => {
      if (confirm('Are you sure you want to reset all progress? This will delete all your scores and recordings.')) {
        this.completedIndices.clear();
        this.recordedBlobs.clear();
        this.recordedSentences.clear();
        this.unscrambleScore = 0;
        this.matchedPairsCount = 0;
        this.unscrambleCompleted = false;
        this.memoryCompleted = false;
        this.score = 0;
        this.answeredCount = 0;

        // Reset activities
        this.unscrambleUsedSentences?.clear();

        this.shadowRoot.querySelector('.form-overlay').style.display = 'none';
        this.shadowRoot.querySelector('.report-area').innerHTML = '';
        this.shadowRoot.querySelector('.initial-form').style.display = 'block';

        this.loadData();
      }
    };
  }

  async _submitScore() {
    if (this.isSubmitting || this.hasSubmitted) return;

    const submitBtn = this.shadowRoot.getElementById('submit-score-btn');
    const originalText = submitBtn ? submitBtn.textContent : 'Submit Score Online';

    const reportTeacherCodeInput = this.shadowRoot.getElementById('report-teacher-code');
    const currentTeacherCode = reportTeacherCodeInput ? reportTeacherCodeInput.value.trim() : this.studentInfo.teacherCode;
    
    // Cache for reuse
    this.studentInfo.teacherCode = currentTeacherCode;

    if (currentTeacherCode !== this.code) {
        alert('Invalid or missing Submit Code. Please take a screenshot of this report and show it to your teacher instead.');
        return;
    }

    this.isSubmitting = true;
    if (submitBtn) {
        submitBtn.innerHTML = '<span class="tj-spinner"></span>Submitting...';
        submitBtn.disabled = true;
    }

    const storyTitle = this.getAttribute('story-title') || 'Story Practice';
    
    // Calculate final score
    const selectionRatio = this.data.length > 0 ? this.score / this.data.length : 0;
    const unscrambleTotal = this.unscrambleData.length || this.unscrambleTotal;
    const scrambleRatio = unscrambleTotal > 0 ? this.unscrambleScore / unscrambleTotal : 0;
    const memoryTotal = (this.memoryGameData.length / 2) || this.memoryTotal;
    const memoryRatio = memoryTotal > 0 ? (this.matchedPairsCount / memoryTotal) : 0;

    let weightSelection = 85;
    let weightScramble = 10;
    let weightMemory = 5;

    if (this.unscrambleData.length === 0) {
      weightSelection += weightScramble;
      weightScramble = 0;
    }

    const totalScore = (selectionRatio * weightSelection) + (scrambleRatio * weightScramble) + (memoryRatio * weightMemory);

    const payload = {
        nickname: this.studentInfo.nickname,
        homeroom: this.studentInfo.homeroom || '',
        studentId: this.studentInfo.number,
        quizName: 'Read- ' + storyTitle,
        score: Math.round(totalScore),
        total: 100
    };

    try {
        await fetch(this.submissionUrl, {
            method: 'POST',
            mode: 'no-cors',
            body: JSON.stringify(payload)
        });
        
        this.hasSubmitted = true;
        this.isSubmitting = false;
        alert('Score successfully submitted!');
        if (submitBtn) {
            submitBtn.textContent = 'Submitted ✓';
            submitBtn.disabled = true;
            submitBtn.style.background = 'var(--tj-text-muted)';
        }
    } catch (err) {
        console.error('Error submitting score:', err);
        alert('There was an error submitting your score. Please try again.');
        if (submitBtn) {
            submitBtn.textContent = originalText;
            submitBtn.disabled = false;
        }
        this.isSubmitting = false;
    }
  }

  swapLanguages() {
    const oldOrg = this.getAttribute('lang-original') || 'en';
    const oldTrans = this.getAttribute('lang-translation') || 'th';

    this.setAttribute('lang-original', oldTrans);
    this.setAttribute('lang-translation', oldOrg);
    this.isSwapped = !this.isSwapped;
    this.selectedVoiceName = null;
    this._updateVoiceList();

    // Keep lang selector buttons in sync
    const orgBtn = this.shadowRoot.querySelector('.lang-btn-original');
    const transBtn = this.shadowRoot.querySelector('.lang-btn-translation');
    if (orgBtn) orgBtn.classList.toggle('active', !this.isSwapped);
    if (transBtn) transBtn.classList.toggle('active', this.isSwapped);

    this.data = this.data.map(item => {
      const newOriginal = item.fullTranslation;
      const newFullTranslation = item.original;
      const newOriginalWord = item.translationWord;
      const newTranslationWord = item.originalWord;

      return {
        ...item,
        original: newOriginal,
        fullTranslation: newFullTranslation,
        originalWord: newOriginalWord,
        translationWord: newTranslationWord,
        // Keep options as requested
      };
    });

    this.displayAllLines();
  }

  render() {
    if (!this.data || this.data.length === 0) return;

    // Populate lang selector button labels
    const langOrg = this.getAttribute('lang-original') || 'en';
    const langTrans = this.getAttribute('lang-translation') || 'th';
    const orgBtn = this.shadowRoot.querySelector('.lang-btn-original');
    const transBtn = this.shadowRoot.querySelector('.lang-btn-translation');
    if (orgBtn) orgBtn.textContent = this.getLanguageName(langOrg);
    if (transBtn) transBtn.textContent = this.getLanguageName(langTrans);

    // Populate sections with data
    this.displayAllLines();
    this.startUnscrambleActivity(false);
    this.startMemoryGame(false);
    this.updateProgress();

    // Initial voice list population
    this._updateVoiceList();

    if (!this._shouldShowAudioControls()) {
      const autoplayContainer = this.shadowRoot.querySelector('#autoplay-container');
      if (autoplayContainer) autoplayContainer.style.display = 'none';
    }
  }
}

if (!customElements.get('tj-reader')) {
  customElements.define('tj-reader', TjReader);
}
if (!customElements.get('lbl-reader')) {
  customElements.define('lbl-reader', class extends TjReader {});
}
