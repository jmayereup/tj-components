import { config, resolveComponentParams } from '../tj-config.js';
import templateHtml from './template.html?raw';
import stylesText from './styles.css?inline';
import sharedStyles from '../tj-shared.css?inline';
import { getBestVoice, shouldShowAudioControls, getAndroidIntentLink } from '../audio-utils.js';

class TjTest extends HTMLElement {
    static get observedAttributes() {
        return ['submission-url', 'test-mode', 'start-code', 'teacher-code', 'submit-code', 'tts', 'enable-tts', 'pass-threshold'];
    }

    get testMode() {
        if (this.hasAttribute('practice-mode') || this.getAttribute('test-mode') === 'false') {
            return false;
        }
        return this.hasAttribute('test-mode');
    }

    set testMode(value) {
        if (value && value !== 'false') {
            this.setAttribute('test-mode', '');
        } else {
            this.removeAttribute('test-mode');
        }
    }

    get tts() {
        return this.hasAttribute('tts') || this.hasAttribute('enable-tts');
    }

    set tts(value) {
        if (value) {
            this.setAttribute('tts', '');
        } else {
            this.removeAttribute('tts');
            this.removeAttribute('enable-tts');
        }
    }

    // Student Code: The start code and submit code are the SAME (given to students to begin and submit)
    get startCode() {
        return this.getAttribute('start-code') || 
               this.getAttribute('start_code') || 
               this.getAttribute('submit-code') || 
               this.getAttribute('submit_code') || 
               this.getAttribute('code') || 
               resolveComponentParams(this).startCode || 
               resolveComponentParams(this).submitCode || 
               resolveComponentParams(this).code || 
               '1234';
    }

    set startCode(value) {
        if (value !== null && value !== undefined) {
            this.setAttribute('start-code', value);
        } else {
            this.removeAttribute('start-code');
        }
    }

    // Teacher Code: Kept PRIVATE by the teacher (used ONLY to unlock screen lockout or administrative reset)
    get teacherCode() {
        return this.getAttribute('teacher-code') || 
               this.getAttribute('teacher_code') || 
               this.getAttribute('reset-code') || 
               this.getAttribute('reset_code') || 
               config.resetCode || 
               '7676';
    }

    set teacherCode(value) {
        if (value !== null && value !== undefined) {
            this.setAttribute('teacher-code', value);
        } else {
            this.removeAttribute('teacher-code');
        }
    }

    // Student Submit Code: Same as startCode! Never alias to private teacherCode
    get submitCode() {
        return (this.getAttribute('submit-code') || 
               this.getAttribute('submit_code') || 
               this.getAttribute('start-code') || 
               this.getAttribute('start_code') || 
               this.getAttribute('code') || 
               resolveComponentParams(this).submitCode || 
               resolveComponentParams(this).startCode || 
               resolveComponentParams(this).code || 
               this.startCode || 
               '1234').trim();
    }

    get defaultPassThreshold() {
        const raw = this.getAttribute('pass-threshold') || resolveComponentParams(this).defaultPassThreshold || '0%';
        return this._parseThreshold(raw);
    }

    constructor() {
        super();
        this.attachShadow({ mode: 'open' });
        this.activityTitle = 'Test';
        this.sections = []; // Array of section objects parsed from content
        this.activeSectionIndex = 0;
        this.sectionResults = []; // Array of result objects per section
        this.testUnlocked = false; // Locked by start code initially if testMode
        this.isVisibilityLocked = false;
        this.tabAwayCount = 0;
        this.testCompleted = false;
        this.selectedVoiceName = null;
        this.currentAudioPlayer = null;
        this.submissionUrl = '';
        this.isSubmitting = false;
        this.hasSubmitted = false;
        this._submittedViaScreenshot = false;
        this.userAnswers = {}; // Global answers map
        this.studentInfo = { nickname: '', studentId: '', homeroom: '' };
        this.completedTimestamp = null;
        this._isEditingStudentInfo = false;
        this._isEvaluatingSection = false;
        this._pendingNextSection = false;
        this._visibilityHandler = null;
        this._blurHandler = null;
        this._focusHandler = null;
        this._blurTimeout = null;
        this._voicesChangedHandler = null;
        this._securityListenersAttached = false;
    }

    attributeChangedCallback(name, oldValue, newValue) {
        if (name === 'submission-url') {
            this.submissionUrl = (newValue || '').trim();
        } else if (name === 'test-mode') {
            if (oldValue === newValue) return;
            if (this.isConnected) {
                this.updateTeacherHeaderButton();
                this.setupSecurityListeners();
                if (this.testMode) {
                    if (!this.testCompleted) {
                        this.testUnlocked = false;
                        this.lockStartOverlay();
                    }
                } else {
                    if (!this.testCompleted && (!this.testUnlocked || !this.hasRequiredStudentInfo())) {
                        this.isVisibilityLocked = false;
                        this._clearPendingBlurLock();
                        const teacherOverlay = this.shadowRoot ? this.shadowRoot.getElementById('teacherLockOverlay') : null;
                        const authModal = this.shadowRoot ? this.shadowRoot.getElementById('teacherAuthModal') : null;
                        if (teacherOverlay) teacherOverlay.classList.remove('active');
                        if (authModal) authModal.classList.remove('active');
                        this.lockStartOverlay();
                    } else {
                        this.unlockAllSecurityOverlays();
                    }
                }
            }
        } else if (name === 'tts' || name === 'enable-tts') {
            if (this.isConnected) {
                this.renderActiveSection();
            }
        }
    }

    validateTeacherCode(val) {
        if (!val || typeof val !== 'string') return false;
        const cleanEntered = val.trim().toLowerCase();
        const cleanTeacher = (this.teacherCode || '').trim().toLowerCase();
        return Boolean(cleanTeacher && cleanEntered === cleanTeacher);
    }

    updateTeacherHeaderButton() {
        const btn = this.shadowRoot ? this.shadowRoot.getElementById('teacherHeaderBtn') : null;
        if (!btn) return;
        if (this.testMode && !this.testCompleted) {
            btn.classList.remove('hidden');
        } else {
            btn.classList.add('hidden');
        }
    }

    allowRetest({ preserveStudentInfo = true } = {}) {
        localStorage.removeItem(this.getStorageKey());
        localStorage.removeItem(`tj_progressive_test_${location.pathname}_${this.activityTitle.replace(/\s+/g, '_')}`);

        this.activeSectionIndex = 0;
        this.testCompleted = false;
        this.tabAwayCount = 0;
        this.isVisibilityLocked = false;
        this._clearPendingBlurLock();
        this.userAnswers = {};
        if (!preserveStudentInfo) {
            this.studentInfo = { nickname: '', studentId: '', homeroom: '' };
        }
        const canSkipStart = preserveStudentInfo && this.hasRequiredStudentInfo();
        this.testUnlocked = canSkipStart;
        this.completedTimestamp = null;
        this._isEditingStudentInfo = false;
        this._isEvaluatingSection = false;
        this._pendingNextSection = false;
        this.hasSubmitted = false;
        this._submittedViaScreenshot = false;
        this._lastEnteredSubmitCode = '';
        this.isSubmitting = false;
        this.sectionResults = this.sections.map(() => ({ completed: false, passed: false, score: 0, total: 0, percentage: 0 }));

        this.saveStateToLocalStorage();

        const finalReport = this.shadowRoot.getElementById('finalReportContainer');
        if (finalReport) {
            finalReport.innerHTML = '';
            finalReport.classList.add('hidden');
        }

        const activeContainer = this.shadowRoot.getElementById('activeSectionContainer');
        if (activeContainer) {
            activeContainer.classList.remove('hidden');
        }

        const sectionModal = this.shadowRoot.getElementById('sectionResultModal');
        if (sectionModal) sectionModal.classList.remove('active');

        const teacherOverlay = this.shadowRoot.getElementById('teacherLockOverlay');
        if (teacherOverlay) teacherOverlay.classList.remove('active');

        const authModal = this.shadowRoot.getElementById('teacherAuthModal');
        if (authModal) authModal.classList.remove('active');

        const resubmitModal = this.shadowRoot.getElementById('resubmitConfirmModal');
        if (resubmitModal) resubmitModal.classList.remove('active');

        const startOverlay = this.shadowRoot.getElementById('startLockOverlay');
        if (canSkipStart) {
            if (startOverlay) startOverlay.classList.remove('active');
        } else {
            this.lockStartOverlay();
        }

        const teacherCodeInput = this.shadowRoot.getElementById('teacherCodeInput');
        if (teacherCodeInput) teacherCodeInput.value = '';

        const modalTeacherCodeInput = this.shadowRoot.getElementById('modalTeacherCodeInput');
        if (modalTeacherCodeInput) modalTeacherCodeInput.value = '';

        const teacherCodeError = this.shadowRoot.getElementById('teacherCodeError');
        if (teacherCodeError) teacherCodeError.classList.add('hidden');

        const modalTeacherCodeError = this.shadowRoot.getElementById('modalTeacherCodeError');
        if (modalTeacherCodeError) modalTeacherCodeError.classList.add('hidden');

        this.updateTabAwayBanner();
        this.updateTeacherHeaderButton();
        this.renderTestUI();
        this.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }

    retest(teacherCode) {
        if (!this.validateTeacherCode(teacherCode)) {
            return false;
        }
        this.allowRetest({ preserveStudentInfo: true });
        return true;
    }

    _decodeHTMLEntities(str) {
        if (!str || typeof str !== 'string') return str;
        if (!str.includes('&')) return str;
        const txt = document.createElement('textarea');
        txt.innerHTML = str;
        return txt.value;
    }

    _clearPendingBlurLock() {
        if (this._blurTimeout) {
            clearTimeout(this._blurTimeout);
            this._blurTimeout = null;
        }
    }

    connectedCallback() {
        this._visibilityHandler = () => {
            if (document.hidden) {
                this._clearPendingBlurLock();
                this._handleScreenLeft();
            }
        };
        this._blurHandler = () => {
            if (!this.testMode || this.testCompleted || !this.testUnlocked) return;
            // Ignore focus loss while a native <select> picker is active (common on iOS Safari)
            const activeEl = this.shadowRoot ? this.shadowRoot.activeElement : document.activeElement;
            if (activeEl && activeEl.tagName === 'SELECT') return;

            this._clearPendingBlurLock();
            this._blurTimeout = setTimeout(() => {
                this._blurTimeout = null;
                const currentActive = this.shadowRoot ? this.shadowRoot.activeElement : document.activeElement;
                if (currentActive && currentActive.tagName === 'SELECT') return;
                if (!document.hasFocus() || document.hidden) {
                    this._handleScreenLeft();
                }
            }, 2000);
        };
        this._focusHandler = () => {
            this._clearPendingBlurLock();
        };
        document.addEventListener('visibilitychange', this._visibilityHandler);
        window.addEventListener('blur', this._blurHandler);
        window.addEventListener('focus', this._focusHandler);

        requestAnimationFrame(async () => {
            const resolved = resolveComponentParams(this);
            // Resolve submission-url property explicitly or fall back to resolved default
            this.submissionUrl = this.getAttribute('submission-url') || this.getAttribute('submission_url') || resolved.submissionUrl || '';

            // Load content from config property, config attribute, url, script tag, or inner text
            if (this.config) {
                this.originalContent = typeof this.config === 'object' ? JSON.stringify(this.config) : String(this.config);
            } else if (this.hasAttribute('config')) {
                this.originalContent = this.getAttribute('config');
            } else if (resolved.dataUrl) {
                try {
                    const res = await fetch(resolved.dataUrl);
                    this.originalContent = await res.text();
                } catch (e) {
                    console.error('Error loading test from dataUrl:', e);
                }
            } else if (this.querySelector('script[type="text/markdown"]')) {
                this.originalContent = this.querySelector('script[type="text/markdown"]').textContent;
            } else if (this.querySelector('script[type="application/json"]')) {
                this.originalContent = this.querySelector('script[type="application/json"]').textContent;
            } else if (this.querySelector('script[type="text/plain"]')) {
                this.originalContent = this.querySelector('script[type="text/plain"]').textContent;
            } else if (this.querySelector('script')) {
                this.originalContent = this.querySelector('script').textContent;
            } else {
                this.originalContent = this.textContent;
            }

            // Decode HTML entities (handles Google Sites HTML sanitizer escaping)
            this.originalContent = this._decodeHTMLEntities(this.originalContent);

            this.loadTemplate();
            this.setupSecurityListeners();
            this.parseContent();

            if (window.speechSynthesis) {
                this._voicesChangedHandler = () => this._updateVoiceList();
                window.speechSynthesis.addEventListener('voiceschanged', this._voicesChangedHandler);
                this._updateVoiceList();
            }

            this.setupEventListeners();

            // Load local storage saved state if available
            const savedState = this.loadStateFromLocalStorage();
            if (savedState) {
                this.restoreState(savedState);
            } else {
                this.renderTestUI();
                this.testUnlocked = false;
                this.lockStartOverlay();
            }
            this.updateTeacherHeaderButton();
        });
    }

    disconnectedCallback() {
        this._clearPendingBlurLock();
        if (this._visibilityHandler) {
            document.removeEventListener('visibilitychange', this._visibilityHandler);
            this._visibilityHandler = null;
        }
        if (this._blurHandler) {
            window.removeEventListener('blur', this._blurHandler);
            this._blurHandler = null;
        }
        if (this._focusHandler) {
            window.removeEventListener('focus', this._focusHandler);
            this._focusHandler = null;
        }
        if (this._voicesChangedHandler && window.speechSynthesis) {
            window.speechSynthesis.removeEventListener('voiceschanged', this._voicesChangedHandler);
            this._voicesChangedHandler = null;
        }
        if (window.speechSynthesis) {
            window.speechSynthesis.cancel();
        }
    }

    _parseThreshold(val) {
        if (val === null || val === undefined || val === '') return 0;
        const str = String(val).trim().toLowerCase();
        if (str === '0' || str === '0%' || str === 'disabled' || str === 'none' || str === 'off') return 0;
        if (str.endsWith('%')) {
            return parseFloat(str.replace('%', '')) / 100;
        }
        const num = parseFloat(str);
        if (isNaN(num)) return 0;
        return num > 1 ? num / 100 : num;
    }

    _handleScreenLeft() {
        if (!this.testMode || this.testCompleted || !this.testUnlocked) return;
        const teacherOverlay = this.shadowRoot.getElementById('teacherLockOverlay');
        if (teacherOverlay && teacherOverlay.classList.contains('active')) return;

        this.tabAwayCount++;
        this.updateTabAwayBanner();
        this.lockTeacherOverlay();
        this.saveStateToLocalStorage();
    }

    updateTabAwayBanner() {
        const banner = this.shadowRoot.getElementById('tabAwayBanner');
        if (!banner) return;
        if (this.tabAwayCount > 0 && this.testMode) {
            const label = this.tabAwayCount === 1 ? 'time' : 'times';
            banner.textContent = `⚠️ Warning: You switched tabs/windows or left the screen ${this.tabAwayCount} ${label}. Please stay focused on your test.`;
            banner.classList.remove('hidden');
        } else {
            banner.classList.add('hidden');
        }
    }

    loadTemplate() {
        const template = document.createElement('template');
        template.innerHTML = `<style>${sharedStyles}</style><style>${stylesText}</style>${templateHtml}`;
        this.shadowRoot.innerHTML = '';
        this.shadowRoot.appendChild(template.content.cloneNode(true));
    }

    setupSecurityListeners() {
        if (this.testMode) {
            this.setAttribute('translate', 'no');
            this.classList.add('notranslate');
        } else {
            this.removeAttribute('translate');
            this.classList.remove('notranslate');
        }

        if (!this._securityListenersAttached && this.shadowRoot) {
            this._securityListenersAttached = true;
            const blockIfTestMode = (e) => {
                if (this.testMode) e.preventDefault();
            };
            this.shadowRoot.addEventListener('contextmenu', blockIfTestMode);
            this.shadowRoot.addEventListener('copy', blockIfTestMode);
            this.shadowRoot.addEventListener('cut', blockIfTestMode);
            this.shadowRoot.addEventListener('paste', blockIfTestMode);
        }
    }

    hasRequiredStudentInfo() {
        return Boolean((this.studentInfo?.nickname || '').trim() && (this.studentInfo?.studentId || '').trim());
    }

    _syncStartOverlayUI() {
        if (!this.shadowRoot) return;
        const iconElem = this.shadowRoot.getElementById('startOverlayIcon');
        const titleElem = this.shadowRoot.getElementById('startOverlayTitle');
        const descElem = this.shadowRoot.getElementById('startOverlayDesc');
        const codeGroup = this.shadowRoot.getElementById('startCodeGroup');
        const unlockBtn = this.shadowRoot.getElementById('unlockStartBtn');
        const nicknameInput = this.shadowRoot.getElementById('startNicknameInput');
        const studentIdInput = this.shadowRoot.getElementById('startStudentIdInput');
        const homeroomInput = this.shadowRoot.getElementById('startHomeroomInput');

        if (iconElem) iconElem.textContent = this.testMode ? '🔒' : '📝';
        if (titleElem) titleElem.textContent = this.activityTitle || 'Test';
        if (descElem) {
            descElem.textContent = this.testMode
                ? 'Enter your student information and the Start Code provided by your teacher to begin the test.'
                : 'Enter your student information to begin.';
        }
        if (codeGroup) codeGroup.classList.toggle('hidden', !this.testMode);
        if (unlockBtn) unlockBtn.textContent = this.testMode ? 'Begin Test' : 'Begin';

        if (nicknameInput) nicknameInput.value = this.studentInfo?.nickname || '';
        if (studentIdInput) studentIdInput.value = this.studentInfo?.studentId || '';
        if (homeroomInput) homeroomInput.value = this.studentInfo?.homeroom || '';
    }

    updateSecurityState() {
        if (!this.testCompleted && (!this.testUnlocked || !this.hasRequiredStudentInfo())) {
            this.lockStartOverlay();
        } else {
            this.unlockAllSecurityOverlays();
        }
    }

    lockStartOverlay() {
        this._syncStartOverlayUI();
        const errorMsg = this.shadowRoot.getElementById('startCodeError');
        if (errorMsg) errorMsg.classList.add('hidden');
        const overlay = this.shadowRoot.getElementById('startLockOverlay');
        if (overlay) overlay.classList.add('active');
    }

    lockTeacherOverlay() {
        this.isVisibilityLocked = true;
        this._clearPendingBlurLock();
        const overlay = this.shadowRoot.getElementById('teacherLockOverlay');
        const input = this.shadowRoot.getElementById('teacherCodeInput');
        if (input) input.value = '';
        const errorMsg = this.shadowRoot.getElementById('teacherCodeError');
        if (errorMsg) errorMsg.classList.add('hidden');
        if (overlay) overlay.classList.add('active');
    }

    unlockAllSecurityOverlays() {
        this.isVisibilityLocked = false;
        this._clearPendingBlurLock();
        const startOverlay = this.shadowRoot.getElementById('startLockOverlay');
        const teacherOverlay = this.shadowRoot.getElementById('teacherLockOverlay');
        const authModal = this.shadowRoot.getElementById('teacherAuthModal');
        const input = this.shadowRoot.getElementById('teacherCodeInput');
        if (input) input.value = '';
        if (startOverlay) startOverlay.classList.remove('active');
        if (teacherOverlay) teacherOverlay.classList.remove('active');
        if (authModal) authModal.classList.remove('active');
    }

    parseContent() {
        const content = (this.originalContent || '').trim();
        if (!content) return;

        let parsedJson = null;
        try {
            parsedJson = JSON.parse(content);
        } catch (e) {
            parsedJson = null;
        }

        this.sections = [];

        if (parsedJson && typeof parsedJson === 'object') {
            this.parseJsonContent(parsedJson);
        } else {
            this.parseMarkdownContent(content);
        }

        // Initialize section results array
        this.sectionResults = this.sections.map(() => ({
            completed: false,
            passed: false,
            score: 0,
            total: 0,
            percentage: 0
        }));
    }

    parseJsonContent(data) {
        if (data.title) {
            this.activityTitle = data.title;
            const titleElem = this.shadowRoot.getElementById('testTitle');
            if (titleElem) titleElem.textContent = this.activityTitle;
        }

        const globalPassThreshold = data.passThreshold || data.pass_threshold || data.pass || this.defaultPassThreshold;
        const passThreshold = this._parseThreshold(globalPassThreshold);
        const passLabel = `${Math.round(passThreshold * 100)}%`;
        const rawSections = Array.isArray(data.sections) ? data.sections : (Array.isArray(data) ? data : []);

        rawSections.forEach((sec, idx) => {
            const secTitle = sec.title || `Section ${idx + 1}`;
            const secInstructions = (sec.instructions || sec.instruction || sec.directions || sec.direction || '').trim();

            const rawPassages = Array.isArray(sec.passages) ? sec.passages : (sec.passage ? [sec.passage] : []);
            const passages = rawPassages.map(p => {
                if (typeof p === 'string') return { text: p.trim(), explicitTTS: false };
                return { text: (p.text || '').trim(), explicitTTS: Boolean(p.tts || p.explicitTTS) };
            });

            const questions = (sec.questions || []).map(q => {
                const options = q.options || q.o || [];
                const answer = q.answer !== undefined ? q.answer : (q.a || '');
                const questionText = q.question || q.q || '';
                const situationText = q.situation || q.context || q.s || '';
                const explanation = q.explanation || q.e || '';
                return this.normalizeQuestion({
                    s: situationText,
                    q: questionText,
                    o: Array.isArray(options) ? options : [],
                    a: answer,
                    e: explanation
                });
            });

            const vocabulary = (sec.vocabulary || sec.vocab || []).map(v => {
                return {
                    word: v.word || '',
                    def: v.def || v.definition || ''
                };
            });

            const cloze = (sec.cloze || []).map(c => {
                const text = typeof c === 'string' ? c : (c.text || '');
                let words = (typeof c === 'object' && Array.isArray(c.words) && c.words.length > 0)
                    ? [...c.words]
                    : [];
                if (words.length === 0 && text) {
                    const asteriskMatches = text.match(/\*([^*]+)\*/g);
                    if (asteriskMatches) {
                        words = asteriskMatches.map(m => m.replace(/\*/g, ''));
                    }
                }
                return { text, words, title: (typeof c === 'object' && c.title) ? c.title : '' };
            });

            const secPassThreshold = (sec.passThreshold !== undefined || sec.pass_threshold !== undefined || sec.pass !== undefined)
                ? this._parseThreshold(sec.passThreshold ?? sec.pass_threshold ?? sec.pass)
                : passThreshold;
            const secPassLabel = `${Math.round(secPassThreshold * 100)}%`;

            this.sections.push({
                index: idx,
                title: secTitle,
                instructions: secInstructions,
                passThreshold: secPassThreshold,
                passPercentageLabel: secPassLabel,
                passages,
                questions,
                vocabulary,
                cloze
            });
        });
    }

    parseMarkdownContent(content) {
        const rawSections = content.split('---').map(s => s.trim()).filter(Boolean);
        if (rawSections.length === 0) return;

        // Parse first section line for overall test title if present
        let firstBlock = rawSections[0];
        const lines = firstBlock.split('\n').map(l => l.trim()).filter(Boolean);
        const firstLineLower = (lines[0] || '').toLowerCase();
        const firstIsBlockHeader = firstLineLower.startsWith('section') ||
                                   firstLineLower.startsWith('text') ||
                                   firstLineLower.startsWith('questions') ||
                                   firstLineLower.startsWith('vocab') ||
                                   firstLineLower.startsWith('cloze') ||
                                   firstLineLower.startsWith('instruction') ||
                                   firstLineLower.startsWith('direction');
        if (lines.length > 0 && !firstIsBlockHeader) {
            this.activityTitle = lines[0];
            const titleElem = this.shadowRoot.getElementById('testTitle');
            if (titleElem) titleElem.textContent = this.activityTitle;
        }

        let currentSection = null;
        let defaultSectionIndex = 1;

        for (let i = 0; i < rawSections.length; i++) {
            const block = rawSections[i];
            const blockLines = block.split('\n');
            const rawHeaderLine = (blockLines[0] || '').trim();
            const headerLine = rawHeaderLine.toLowerCase();
            const bodyContent = blockLines.slice(1).join('\n');

            const isKnownType = headerLine.startsWith('section') || 
                                headerLine.startsWith('text') || 
                                headerLine.startsWith('questions') || 
                                headerLine.startsWith('vocab') || 
                                headerLine.startsWith('cloze') ||
                                headerLine.startsWith('instruction') ||
                                headerLine.startsWith('direction');

            if (headerLine.startsWith('section')) {
                const titleMatch = rawHeaderLine.match(/title=["']([^"']+)["']/i);
                const instructionsMatch = rawHeaderLine.match(/(?:instructions|instruction|directions|direction)=["']([^"']+)["']/i);

                const title = titleMatch ? titleMatch[1] : `Section ${defaultSectionIndex}`;
                const instructions = instructionsMatch ? instructionsMatch[1] : '';
                const passThreshold = this.defaultPassThreshold;
                const passLabel = `${Math.round(passThreshold * 100)}%`;

                currentSection = {
                    index: this.sections.length,
                    title: title,
                    instructions: instructions,
                    passThreshold: passThreshold,
                    passPercentageLabel: passLabel,
                    passages: [],
                    questions: [],
                    vocabulary: [],
                    cloze: []
                };
                this.sections.push(currentSection);
                defaultSectionIndex++;
            } else {
                if (i === 0 && !isKnownType) {
                    // First block was just the overall title, skip creating a dummy empty section
                    continue;
                }

                if (!currentSection) {
                    currentSection = {
                        index: 0,
                        title: 'Section 1',
                        instructions: '',
                        passThreshold: this.defaultPassThreshold,
                        passPercentageLabel: `${Math.round(this.defaultPassThreshold * 100)}%`,
                        passages: [],
                        questions: [],
                        vocabulary: [],
                        cloze: []
                    };
                    this.sections.push(currentSection);
                }

                if (headerLine.startsWith('text')) {
                    const isTTSExplicit = headerLine.includes('tts');
                    currentSection.passages.push({
                        text: bodyContent.trim(),
                        explicitTTS: isTTSExplicit
                    });
                } else if (headerLine.startsWith('questions')) {
                    const parsedQs = this.parseQuestionsBlock(bodyContent);
                    currentSection.questions.push(...parsedQs);
                } else if (headerLine.startsWith('vocab')) {
                    const parsedVocab = this.parseVocabBlock(bodyContent);
                    currentSection.vocabulary.push(...parsedVocab);
                } else if (headerLine.startsWith('cloze')) {
                    const parsedCloze = this.parseClozeBlock(bodyContent);
                    currentSection.cloze.push(parsedCloze);
                } else if (headerLine.startsWith('instruction') || headerLine.startsWith('direction')) {
                    currentSection.instructions = bodyContent.trim();
                }
            }
        }
    }

    normalizeQuestion(q) {
        // Strip question number or letter prefix from question text (e.g. "1. ", "Q1: ", "1) ", "(1) ")
        let cleanQ = (q.q || '').trim();
        cleanQ = cleanQ.replace(/^(?:Q\d*[\.:\)]|\d+[\.:\)]|\(\d+\))\s*/i, '').trim();

        // Raw options and answer
        const rawOptions = (q.o || []).map(opt => String(opt).trim());
        const rawAnswer = String(q.a || '').trim();

        // Helper to strip option letter/number prefix e.g. "a. ", "b) ", "(c) ", "1. "
        const stripOptPrefix = (str) => {
            return str.replace(/^(?:\((?:[a-fA-F]|\d{1,2})\)|(?:[a-fA-F]|\d{1,2})[\.\)])\s*/, '').trim();
        };

        const cleanOptions = rawOptions.map(opt => stripOptPrefix(opt));

        // Resolve answer text
        let answerText = '';
        if (rawAnswer) {
            const strippedRawAns = stripOptPrefix(rawAnswer);
            // 1. Direct match with a clean option
            const directMatch = strippedRawAns ? cleanOptions.find(opt => opt.toLowerCase() === strippedRawAns.toLowerCase()) : undefined;
            if (directMatch !== undefined) {
                answerText = directMatch;
            } else {
                // 2. Check if rawAnswer matched an original option before stripping
                const origIdx = rawOptions.findIndex(opt => opt.toLowerCase() === rawAnswer.toLowerCase());
                if (origIdx !== -1) {
                    answerText = cleanOptions[origIdx];
                } else {
                    // 3. Check if rawAnswer is a single letter or prefix (e.g. 'a', 'a.', 'b)', '(c)')
                    const letterMatch = rawAnswer.match(/^\(?([a-fA-F])\)?[\.\)]?$/i);
                    if (letterMatch) {
                        const charCode = letterMatch[1].toLowerCase().charCodeAt(0);
                        const idx = charCode - 97; // 'a' -> 0, 'b' -> 1, etc.
                        if (idx >= 0 && idx < cleanOptions.length) {
                            answerText = cleanOptions[idx];
                        }
                    }
                    // 4. Check if rawAnswer is a numeric index
                    if (!answerText && /^\d+$/.test(rawAnswer)) {
                        const numIdx = parseInt(rawAnswer, 10);
                        if (numIdx >= 0 && numIdx < cleanOptions.length) {
                            answerText = cleanOptions[numIdx];
                        } else if (numIdx - 1 >= 0 && numIdx - 1 < cleanOptions.length) {
                            answerText = cleanOptions[numIdx - 1];
                        }
                    }
                    if (!answerText) {
                        answerText = strippedRawAns;
                    }
                }
            }
        }

        // Shuffle options
        const shuffledOptions = [...cleanOptions];
        this.shuffleArray(shuffledOptions);

        return {
            s: q.s || '',
            q: cleanQ,
            o: shuffledOptions,
            a: answerText,
            e: q.e || ''
        };
    }

    parseQuestionsBlock(text) {
        const lines = text.split('\n');
        const questions = [];
        let currentQ = null;
        let lastField = null;

        for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;

            if (trimmed.startsWith('S:') || trimmed.startsWith('Situation:')) {
                if (currentQ && (currentQ.q || currentQ.o.length > 0)) {
                    questions.push(this.normalizeQuestion(currentQ));
                    currentQ = null;
                }
                if (!currentQ) {
                    currentQ = { s: '', q: '', o: [], a: '', e: '' };
                }
                const sitVal = trimmed.replace(/^(S:|Situation:)/i, '').trim();
                currentQ.s = currentQ.s ? `${currentQ.s}\n${sitVal}` : sitVal;
                lastField = 's';
            } else if (trimmed.startsWith('Q:') || trimmed.startsWith('Q.')) {
                if (currentQ && currentQ.q) {
                    questions.push(this.normalizeQuestion(currentQ));
                    currentQ = null;
                }
                if (!currentQ) {
                    currentQ = { s: '', q: '', o: [], a: '', e: '' };
                }
                const qVal = trimmed.substring(2).trim();
                currentQ.q = currentQ.q ? `${currentQ.q}\n${qVal}` : qVal;
                lastField = 'q';
            } else if (trimmed.startsWith('A:') && currentQ) {
                const ansText = trimmed.substring(2).trim();
                const isCorrect = ansText.includes('[correct]');
                const cleanAns = ansText.replace('[correct]', '').trim();
                currentQ.o.push(cleanAns);
                if (isCorrect) currentQ.a = cleanAns;
                lastField = 'a';
            } else if (trimmed.startsWith('E:') && currentQ) {
                const expVal = trimmed.substring(2).trim();
                currentQ.e = currentQ.e ? `${currentQ.e}\n${expVal}` : expVal;
                lastField = 'e';
            } else if (currentQ && lastField === 'e') {
                currentQ.e += '\n' + trimmed;
            } else if (currentQ && currentQ.o.length === 0 && !currentQ.a) {
                if (currentQ.q) {
                    currentQ.q += '\n' + trimmed;
                } else if (currentQ.s) {
                    currentQ.s += '\n' + trimmed;
                }
            }
        }
        if (currentQ) questions.push(this.normalizeQuestion(currentQ));
        return questions;
    }

    parseVocabBlock(text) {
        const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
        const vocab = [];

        for (const line of lines) {
            const colonIdx = line.indexOf(':');
            if (colonIdx !== -1) {
                const word = line.slice(0, colonIdx).trim();
                const def = line.slice(colonIdx + 1).trim();
                if (word && def) {
                    vocab.push({ word, def });
                }
            }
        }
        return vocab;
    }

    parseClozeBlock(text) {
        const asteriskMatches = text.match(/\*([^*]+)\*/g);
        let words = [];
        if (asteriskMatches) {
            words = asteriskMatches.map(m => m.replace(/\*/g, ''));
        }
        return { text, words };
    }

    setupEventListeners() {
        const shadow = this.shadowRoot;

        // Unlock Start button
        const unlockStartBtn = shadow.getElementById('unlockStartBtn');
        const startNicknameInput = shadow.getElementById('startNicknameInput');
        const startStudentIdInput = shadow.getElementById('startStudentIdInput');
        const startHomeroomInput = shadow.getElementById('startHomeroomInput');
        const startCodeInput = shadow.getElementById('startCodeInput');

        if (unlockStartBtn) {
            const handleStartUnlock = () => {
                const nickname = startNicknameInput ? startNicknameInput.value.trim() : '';
                const studentId = startStudentIdInput ? startStudentIdInput.value.trim() : '';
                const homeroom = startHomeroomInput ? startHomeroomInput.value.trim() : '';
                const errorMsg = shadow.getElementById('startCodeError');

                if (!nickname || !studentId) {
                    if (errorMsg) {
                        errorMsg.textContent = '⚠️ Student Nickname and Student ID are required to begin.';
                        errorMsg.classList.remove('hidden');
                    }
                    if (!nickname && startNicknameInput) {
                        startNicknameInput.focus();
                    } else if (!studentId && startStudentIdInput) {
                        startStudentIdInput.focus();
                    }
                    return;
                }

                if (this.testMode) {
                    const val = startCodeInput ? startCodeInput.value.trim() : '';
                    const cleanVal = val.toLowerCase();
                    const matchesStart = cleanVal === (this.startCode || '').trim().toLowerCase();
                    const matchesTeacher = cleanVal === (this.teacherCode || '').trim().toLowerCase();

                    if (!matchesStart && !matchesTeacher) {
                        if (errorMsg) {
                            errorMsg.textContent = 'Invalid start code. Please check and try again.';
                            errorMsg.classList.remove('hidden');
                        }
                        if (startCodeInput) startCodeInput.focus();
                        return;
                    }
                }

                this.studentInfo = { nickname, studentId, homeroom };
                this.testUnlocked = true;
                if (startCodeInput) startCodeInput.value = '';
                if (errorMsg) errorMsg.classList.add('hidden');
                shadow.getElementById('startLockOverlay').classList.remove('active');
                this.renderTestUI();
                this.saveStateToLocalStorage();
            };
            unlockStartBtn.onclick = handleStartUnlock;
            [startNicknameInput, startStudentIdInput, startHomeroomInput, startCodeInput].forEach((input) => {
                if (input) {
                    input.onkeydown = (e) => {
                        if (e.key === 'Enter') {
                            e.preventDefault();
                            handleStartUnlock();
                        }
                    };
                }
            });
        }

        // Unlock Teacher button & Reset/Re-Test button on Lockout Overlay
        const unlockTeacherBtn = shadow.getElementById('unlockTeacherBtn');
        const retestLockoutBtn = shadow.getElementById('retestLockoutBtn');
        const teacherCodeInput = shadow.getElementById('teacherCodeInput');
        if (unlockTeacherBtn) {
            const handleTeacherUnlock = () => {
                const input = shadow.getElementById('teacherCodeInput');
                const val = input ? input.value.trim() : '';
                if (this.validateTeacherCode(val)) {
                    this.isVisibilityLocked = false;
                    this._clearPendingBlurLock();
                    if (input) input.value = '';
                    shadow.getElementById('teacherCodeError').classList.add('hidden');
                    shadow.getElementById('teacherLockOverlay').classList.remove('active');
                    this.saveStateToLocalStorage();
                } else {
                    const err = shadow.getElementById('teacherCodeError');
                    if (err) {
                        err.textContent = 'Invalid teacher code.';
                        err.classList.remove('hidden');
                    }
                }
            };
            unlockTeacherBtn.onclick = handleTeacherUnlock;
            if (teacherCodeInput) {
                teacherCodeInput.onkeydown = (e) => {
                    if (e.key === 'Enter') {
                        e.preventDefault();
                        handleTeacherUnlock();
                    }
                };
            }
        }

        if (retestLockoutBtn) {
            retestLockoutBtn.onclick = () => {
                const input = shadow.getElementById('teacherCodeInput');
                const val = input ? input.value.trim() : '';
                if (this.validateTeacherCode(val)) {
                    if (input) input.value = '';
                    shadow.getElementById('teacherCodeError').classList.add('hidden');
                    this.allowRetest({ preserveStudentInfo: true });
                } else {
                    const err = shadow.getElementById('teacherCodeError');
                    if (err) {
                        err.textContent = 'Invalid teacher code. Required to authorize re-test.';
                        err.classList.remove('hidden');
                    }
                }
            };
        }

        // Teacher Header button & In-Test Authorization Modal
        const teacherHeaderBtn = shadow.getElementById('teacherHeaderBtn');
        const teacherAuthModal = shadow.getElementById('teacherAuthModal');
        const cancelTeacherAuthBtn = shadow.getElementById('cancelTeacherAuthBtn');
        const confirmTeacherRetestBtn = shadow.getElementById('confirmTeacherRetestBtn');
        const modalTeacherCodeInput = shadow.getElementById('modalTeacherCodeInput');
        const modalTeacherCodeError = shadow.getElementById('modalTeacherCodeError');

        if (teacherHeaderBtn && teacherAuthModal) {
            teacherHeaderBtn.onclick = () => {
                if (modalTeacherCodeInput) modalTeacherCodeInput.value = '';
                if (modalTeacherCodeError) modalTeacherCodeError.classList.add('hidden');
                teacherAuthModal.classList.add('active');
                if (modalTeacherCodeInput) modalTeacherCodeInput.focus();
            };
        }

        if (cancelTeacherAuthBtn && teacherAuthModal) {
            cancelTeacherAuthBtn.onclick = () => {
                teacherAuthModal.classList.remove('active');
                if (modalTeacherCodeInput) modalTeacherCodeInput.value = '';
                if (modalTeacherCodeError) modalTeacherCodeError.classList.add('hidden');
            };
        }

        if (confirmTeacherRetestBtn && teacherAuthModal) {
            const handleModalRetest = () => {
                const val = modalTeacherCodeInput ? modalTeacherCodeInput.value.trim() : '';
                if (this.validateTeacherCode(val)) {
                    if (modalTeacherCodeInput) modalTeacherCodeInput.value = '';
                    if (modalTeacherCodeError) modalTeacherCodeError.classList.add('hidden');
                    this.allowRetest({ preserveStudentInfo: true });
                } else {
                    if (modalTeacherCodeError) {
                        modalTeacherCodeError.textContent = 'Invalid teacher code. Required to authorize re-test.';
                        modalTeacherCodeError.classList.remove('hidden');
                    }
                }
            };

            confirmTeacherRetestBtn.onclick = handleModalRetest;
            if (modalTeacherCodeInput) {
                modalTeacherCodeInput.onkeydown = (e) => {
                    if (e.key === 'Enter') {
                        e.preventDefault();
                        handleModalRetest();
                    }
                };
            }
        }

        // Voice button
        const voiceBtn = shadow.getElementById('voice-btn');
        if (voiceBtn) {
            voiceBtn.onclick = () => {
                const voiceOverlay = shadow.getElementById('voiceOverlay');
                if (voiceOverlay) voiceOverlay.classList.remove('hidden');
            };
        }

        const closeVoiceBtn = shadow.getElementById('closeVoiceOverlayBtn');
        if (closeVoiceBtn) {
            closeVoiceBtn.onclick = () => {
                const voiceOverlay = shadow.getElementById('voiceOverlay');
                if (voiceOverlay) voiceOverlay.classList.add('hidden');
            };
        }

        // Result Modal Retry / Fix Mistakes Button
        const retryBtn = shadow.getElementById('resultModalRetryBtn');
        if (retryBtn) {
            retryBtn.onclick = () => {
                this._isEvaluatingSection = false;
                this._pendingNextSection = false;
                this.testCompleted = false;
                shadow.getElementById('sectionResultModal').classList.remove('active');
                this.renderTestUI();
                this.scrollIntoView({ behavior: 'smooth', block: 'start' });
            };
        }

        // Result Modal Continue Button
        const continueBtn = shadow.getElementById('resultModalContinueBtn');
        if (continueBtn) {
            continueBtn.onclick = () => {
                this._isEvaluatingSection = false;
                shadow.getElementById('sectionResultModal').classList.remove('active');
                if (this._pendingNextSection && this.activeSectionIndex < this.sections.length - 1) {
                    this._pendingNextSection = false;
                    this.activeSectionIndex++;
                }
                if (this.testCompleted) {
                    this.renderFinalReport();
                } else {
                    this.renderTestUI();
                }
                this.scrollIntoView({ behavior: 'smooth', block: 'start' });
            };
        }

        // Resubmit Confirmation Modal (Practice Mode)
        const resubmitConfirmModal = shadow.getElementById('resubmitConfirmModal');
        const cancelResubmitBtn = shadow.getElementById('cancelResubmitBtn');
        const confirmResubmitBtn = shadow.getElementById('confirmResubmitBtn');

        if (cancelResubmitBtn && resubmitConfirmModal) {
            cancelResubmitBtn.onclick = () => {
                resubmitConfirmModal.classList.remove('active');
            };
        }

        if (confirmResubmitBtn && resubmitConfirmModal) {
            confirmResubmitBtn.onclick = () => {
                resubmitConfirmModal.classList.remove('active');
                this.submitScoreReport(Boolean(this._pendingResubmitScreenshot), true);
            };
        }

        if (resubmitConfirmModal) {
            resubmitConfirmModal.addEventListener('click', (e) => {
                if (e.target === resubmitConfirmModal) {
                    resubmitConfirmModal.classList.remove('active');
                }
            });
        }
    }

    _updateVoiceList() {
        if (!window.speechSynthesis) return;
        const voices = window.speechSynthesis.getVoices();
        const voiceList = this.shadowRoot.querySelector('.voice-list');
        if (!voiceList) return;

        const langVoices = voices.filter(v => v.lang.startsWith('en'));
        const bestVoice = getBestVoice(window.speechSynthesis, 'en-US');

        voiceList.innerHTML = '';
        langVoices.sort((a, b) => a.name.localeCompare(b.name));

        langVoices.forEach(voice => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = `voice-option-btn ${this.selectedVoiceName === voice.name ? 'active' : ''}`;

            let innerHTML = `<span>${this.escapeHtml(voice.name)}</span>`;
            if (bestVoice && voice.name === bestVoice.name) {
                innerHTML += `<span class="badge">Best</span>`;
            }
            btn.innerHTML = innerHTML;

            btn.onclick = () => {
                this.selectedVoiceName = voice.name;
                this._updateVoiceList();
                this.shadowRoot.getElementById('voiceOverlay').classList.add('hidden');
            };
            voiceList.appendChild(btn);
        });
    }

    renderTestUI() {
        if (this.sections.length === 0) return;
        this.updateTeacherHeaderButton();
        this.renderSectionStepper();
        this.renderActiveSection();
    }

    renderSectionStepper() {
        const stepperContainer = this.shadowRoot.getElementById('sectionStepper');
        if (!stepperContainer) return;
        stepperContainer.innerHTML = '';

        if (this.sections.length <= 1) {
            stepperContainer.style.display = 'none';
            return;
        } else {
            stepperContainer.style.display = 'flex';
        }

        this.sections.forEach((sec, idx) => {
            const item = document.createElement('div');
            item.className = 'tj-stepper-item';

            const res = this.sectionResults[idx];
            let icon = `<span class="tj-stepper-icon">${idx + 1}</span>`;
            const isUnlocked = !this.testMode || idx === 0 || (this.sectionResults[idx - 1] && this.sectionResults[idx - 1].passed) || res.completed;

            if (res.completed) {
                if (res.passed) {
                    item.classList.add('passed');
                    icon = `<span class="tj-stepper-icon">✓</span>`;
                } else {
                    item.classList.add('failed');
                    icon = `<span class="tj-stepper-icon">✖</span>`;
                }
            } else if (idx === this.activeSectionIndex) {
                item.classList.add('active');
                icon = `<span class="tj-stepper-icon">${idx + 1}</span>`;
            } else if (!isUnlocked) {
                item.classList.add('locked');
                icon = `<span class="tj-stepper-icon">🔒</span>`;
            }

            if (isUnlocked && idx !== this.activeSectionIndex) {
                item.style.cursor = 'pointer';
                item.addEventListener('click', () => {
                    if (window.speechSynthesis) {
                        window.speechSynthesis.cancel();
                    }
                    this.activeSectionIndex = idx;
                    if (!this.testMode) {
                        this.testCompleted = false;
                    }
                    this.renderTestUI();
                    this.scrollIntoView({ behavior: 'smooth', block: 'start' });
                });
            }

            item.innerHTML = `${icon} <span>${this.escapeHtml(sec.title)}</span>`;
            stepperContainer.appendChild(item);
        });
    }

    renderActiveSection() {
        const mainContainer = this.shadowRoot.getElementById('activeSectionContainer');
        const finalReport = this.shadowRoot.getElementById('finalReportContainer');
        if (!mainContainer) return;

        if (this.testCompleted) {
            mainContainer.classList.add('hidden');
            if (finalReport) {
                finalReport.classList.remove('hidden');
                if (!finalReport.innerHTML.trim()) {
                    this.renderFinalReport();
                }
            }
            return;
        } else {
            mainContainer.classList.remove('hidden');
            if (finalReport) finalReport.classList.add('hidden');
        }

        const section = this.sections[this.activeSectionIndex];
        if (!section) return;

        // Reset container HTML
        mainContainer.innerHTML = '';

        const sectionCard = document.createElement('div');
        sectionCard.className = 'tj-section-card';

        // Section Banner
        const banner = document.createElement('div');
        banner.className = 'tj-section-header-banner';
        const reqText = section.passThreshold === 0 ? 'No minimum score (0%)' : section.passPercentageLabel;
        banner.innerHTML = `
            <div class="tj-section-title-badge">
                <span class="tj-section-badge">Section ${section.index + 1}</span>
                <h3 class="tj-h3" style="margin: 0;">${this.escapeHtml(section.title)}</h3>
            </div>
            <div class="tj-pass-threshold-info">Pass Requirement: ${reqText}</div>
            ${section.instructions ? `<div class="tj-section-instructions">${this.formatInstructions(section.instructions)}</div>` : ''}
        `;
        sectionCard.appendChild(banner);

        // Passages & TTS
        if (section.passages.length > 0) {
            section.passages.forEach((p) => {
                const passageBox = document.createElement('div');
                passageBox.className = 'tj-passage-box';
                passageBox.innerHTML = `<div>${this.escapeHtml(p.text).replace(/\n/g, '<br>')}</div>`;

                if (this.tts || p.explicitTTS) {
                    const voiceBtnHost = this.shadowRoot.getElementById('voice-btn');
                    if (voiceBtnHost && shouldShowAudioControls(window.speechSynthesis)) {
                        voiceBtnHost.classList.remove('hidden');
                    }

                    const audioBar = document.createElement('div');
                    audioBar.className = 'tj-passage-audio-bar';

                    const playBtn = document.createElement('button');
                    playBtn.type = 'button';
                    playBtn.className = 'tj-btn tj-btn-secondary';
                    playBtn.innerHTML = `🔊 Listen to Reading`;
                    playBtn.onclick = () => this.playTTS(p.text, playBtn);

                    audioBar.appendChild(playBtn);
                    passageBox.appendChild(audioBar);
                }

                sectionCard.appendChild(passageBox);
            });
        }

        // Vocabulary Matching
        if (section.vocabulary.length > 0) {
            const vocabContainer = document.createElement('div');
            vocabContainer.className = 'tj-vocab-container';
            vocabContainer.innerHTML = `<h4 style="margin: 0; color: var(--tj-text-main);">Vocabulary Matching</h4>`;

            const table = document.createElement('table');
            table.className = 'tj-vocab-table';
            table.innerHTML = `
                <thead>
                    <tr>
                        <th class="tj-vocab-th" style="width: 35%;">Word</th>
                        <th class="tj-vocab-th">Matching Definition</th>
                    </tr>
                </thead>
                <tbody></tbody>
            `;

            const tbody = table.querySelector('tbody');
            const allDefs = section.vocabulary.map(v => v.def);
            this.shuffleArray(allDefs);

            const isCompleted = Boolean(this.sectionResults[section.index]?.completed);
            const isTestModeLocked = isCompleted && this.testMode;

            section.vocabulary.forEach((v, vIdx) => {
                const tr = document.createElement('tr');
                const vKey = `vocab_${section.index}_${v.word}`;
                const savedDef = (this.userAnswers && this.userAnswers[vKey]) || '';

                let feedbackClass = '';
                if (isCompleted && !this.testMode && savedDef) {
                    feedbackClass = savedDef.trim().toLowerCase() === v.def.trim().toLowerCase() ? 'correct' : 'incorrect';
                }

                const optionsHtml = allDefs.map(d => `<option value="${this.escapeHtml(d)}" ${savedDef === d ? 'selected' : ''}>${this.escapeHtml(d)}</option>`).join('');
                tr.innerHTML = `
                    <td class="tj-vocab-td" style="font-weight: 600;">${this.escapeHtml(v.word)}</td>
                    <td class="tj-vocab-td">
                        <select class="tj-vocab-select ${feedbackClass}" data-word="${this.escapeHtml(v.word)}" data-vkey="${vKey}" ${isTestModeLocked ? 'disabled' : ''}>
                            <option value="">-- Choose Definition --</option>
                            ${optionsHtml}
                        </select>
                    </td>
                `;
                const sel = tr.querySelector('.tj-vocab-select');
                if (sel) {
                    sel.addEventListener('change', () => {
                        sel.classList.remove('correct', 'incorrect');
                        this.userAnswers[vKey] = sel.value;
                        this.saveStateToLocalStorage();
                    });
                }
                tbody.appendChild(tr);
            });

            vocabContainer.appendChild(table);
            sectionCard.appendChild(vocabContainer);
        }

        // Cloze Blanks
        if (section.cloze.length > 0) {
            const isCompleted = Boolean(this.sectionResults[section.index]?.completed);
            const isTestModeLocked = isCompleted && this.testMode;

            section.cloze.forEach((clozeData, cIdx) => {
                const clozeBox = document.createElement('div');
                clozeBox.className = 'tj-cloze-box';

                let words = (clozeData.words && clozeData.words.length > 0)
                    ? [...clozeData.words]
                    : ((clozeData.text || '').match(/\*([^*]+)\*/g) || []).map(m => m.replace(/\*/g, ''));

                let bankHtml = '';
                if (words.length > 0) {
                    const shuffledWords = [...words];
                    this.shuffleArray(shuffledWords);
                    bankHtml = `
                        <div class="tj-cloze-word-bank">
                            <div class="tj-cloze-bank-title">Word Bank</div>
                            <div class="tj-cloze-bank-words">
                                ${shuffledWords.map((w, wIdx) => `<span class="tj-cloze-bank-word" data-bank-idx="${wIdx}" data-word="${this.escapeHtml(w)}">${this.escapeHtml(w)}</span>`).join('')}
                            </div>
                        </div>
                    `;
                }

                let clozeIndex = 0;
                const clozeParts = (clozeData.text || '').split(/(\*[^*]+\*)/g);
                let replacedText = clozeParts.map((part) => {
                    if (part.startsWith('*') && part.endsWith('*') && part.length > 2) {
                        const word = part.slice(1, -1);
                        const cKey = `cloze_${section.index}_${cIdx}_${clozeIndex}`;
                        const savedVal = (this.userAnswers && this.userAnswers[cKey]) || '';
                        let feedbackClass = '';
                        if (isCompleted && !this.testMode && savedVal) {
                            feedbackClass = savedVal.trim().toLowerCase() === word.trim().toLowerCase() ? 'correct' : 'incorrect';
                        }
                        const inputHtml = `<input type="text" class="tj-cloze-input ${feedbackClass}" data-cloze-idx="${clozeIndex}" data-ckey="${cKey}" data-target="${this.escapeHtml(word)}" value="${this.escapeHtml(savedVal)}" ${isTestModeLocked ? 'disabled' : ''}>`;
                        clozeIndex++;
                        return inputHtml;
                    }
                    return this.escapeHtml(part).replace(/\n/g, '<br>');
                }).join('');

                clozeBox.innerHTML = `
                    <h4 style="margin-top: 0; color: var(--tj-text-main); margin-bottom: 0.75em;">Fill in the Blanks</h4>
                    ${bankHtml}
                    <div class="tj-cloze-text">${replacedText}</div>
                `;

                // Interactive bank word handling
                const bankWords = Array.from(clozeBox.querySelectorAll('.tj-cloze-bank-word'));
                const inputs = Array.from(clozeBox.querySelectorAll('.tj-cloze-input'));

                const syncBankWords = () => {
                    let hasSelected = false;
                    const usedBankIndices = new Set();

                    inputs.forEach((input) => {
                        const val = input.value.trim();
                        if (val) {
                            input.classList.add('filled');
                            const bankIdx = input.getAttribute('data-placed-bank-idx');
                            if (bankIdx !== null && bankIdx !== undefined) {
                                usedBankIndices.add(bankIdx);
                            } else {
                                const matchingWord = bankWords.find((bw) => {
                                    const bIdx = bw.getAttribute('data-bank-idx');
                                    return bw.getAttribute('data-word') === val && !usedBankIndices.has(bIdx);
                                });
                                if (matchingWord) {
                                    const bIdx = matchingWord.getAttribute('data-bank-idx');
                                    usedBankIndices.add(bIdx);
                                    input.setAttribute('data-placed-bank-idx', bIdx);
                                }
                            }
                        } else {
                            input.classList.remove('filled');
                            input.removeAttribute('data-placed-bank-idx');
                        }
                    });

                    bankWords.forEach((wordSpan) => {
                        const bIdx = wordSpan.getAttribute('data-bank-idx');
                        if (usedBankIndices.has(bIdx)) {
                            wordSpan.classList.add('placed');
                            wordSpan.classList.remove('selected');
                        } else {
                            wordSpan.classList.remove('placed');
                        }
                        if (wordSpan.classList.contains('selected')) {
                            hasSelected = true;
                        }
                    });

                    if (hasSelected) {
                        clozeBox.classList.add('has-selection');
                    } else {
                        clozeBox.classList.remove('has-selection');
                    }
                };

                if (!isTestModeLocked) {
                    bankWords.forEach((wordSpan) => {
                        wordSpan.addEventListener('click', (e) => {
                            e.stopPropagation();
                            const bIdx = wordSpan.getAttribute('data-bank-idx');
                            const isPlaced = wordSpan.classList.contains('placed');
                            const isSelected = wordSpan.classList.contains('selected');

                            if (isPlaced) {
                                const linkedInput = inputs.find(inp => inp.getAttribute('data-placed-bank-idx') === bIdx)
                                    || inputs.find(inp => inp.value.trim() === wordSpan.getAttribute('data-word'));
                                if (linkedInput) {
                                    linkedInput.value = '';
                                    linkedInput.removeAttribute('data-placed-bank-idx');
                                    const cKey = linkedInput.getAttribute('data-ckey');
                                    if (cKey) this.userAnswers[cKey] = '';
                                    linkedInput.dispatchEvent(new Event('input', { bubbles: true }));
                                    linkedInput.dispatchEvent(new Event('change', { bubbles: true }));
                                    this.saveStateToLocalStorage();
                                }
                                bankWords.forEach(w => w.classList.remove('selected'));
                                syncBankWords();
                            } else if (isSelected) {
                                wordSpan.classList.remove('selected');
                                syncBankWords();
                            } else {
                                bankWords.forEach(w => w.classList.remove('selected'));
                                wordSpan.classList.add('selected');
                                syncBankWords();
                            }
                        });
                    });

                    inputs.forEach((input) => {
                        input.addEventListener('click', () => {
                            const selectedSpan = clozeBox.querySelector('.tj-cloze-bank-word.selected');
                            if (selectedSpan) {
                                const wordToInsert = selectedSpan.getAttribute('data-word');
                                const bIdx = selectedSpan.getAttribute('data-bank-idx');

                                input.value = wordToInsert;
                                input.setAttribute('data-placed-bank-idx', bIdx);
                                const cKey = input.getAttribute('data-ckey');
                                if (cKey) this.userAnswers[cKey] = wordToInsert;

                                selectedSpan.classList.remove('selected');
                                input.dispatchEvent(new Event('input', { bubbles: true }));
                                input.dispatchEvent(new Event('change', { bubbles: true }));
                                this.saveStateToLocalStorage();
                                syncBankWords();

                                const currentIdx = inputs.indexOf(input);
                                const nextEmpty = inputs.slice(currentIdx + 1).find(inp => !inp.value.trim());
                                if (nextEmpty) {
                                    nextEmpty.focus();
                                }
                            } else if (input.value.trim() !== '') {
                                input.value = '';
                                input.removeAttribute('data-placed-bank-idx');
                                const cKey = input.getAttribute('data-ckey');
                                if (cKey) this.userAnswers[cKey] = '';
                                input.dispatchEvent(new Event('input', { bubbles: true }));
                                input.dispatchEvent(new Event('change', { bubbles: true }));
                                this.saveStateToLocalStorage();
                                syncBankWords();
                            }
                        });

                        input.addEventListener('input', () => {
                            input.classList.remove('correct', 'incorrect');
                            const cKey = input.getAttribute('data-ckey');
                            if (cKey) this.userAnswers[cKey] = input.value;
                            this.saveStateToLocalStorage();
                            syncBankWords();
                        });
                    });
                }

                syncBankWords();
                sectionCard.appendChild(clozeBox);
            });
        }

        // Multiple Choice / Written Questions
        if (section.questions.length > 0) {
            const isCompleted = Boolean(this.sectionResults[section.index]?.completed);
            const isTestModeLocked = isCompleted && this.testMode;

            section.questions.forEach((q, qIdx) => {
                const qItem = document.createElement('div');
                qItem.className = 'tj-question-item';

                const isShortAnswer = !q.o || q.o.length === 0;
                const savedAns = (this.userAnswers && this.userAnswers[`q_${section.index}_${qIdx}`]) || '';

                const situationHtml = q.s ? `<div class="tj-question-situation"><strong>Situation:</strong> ${this.escapeHtml(q.s).replace(/\n/g, '<br>')}</div>` : '';
                const questionTextHtml = q.q ? `<p class="tj-question-title">${this.escapeHtml(q.q).replace(/\n/g, '<br>')}</p>` : '';

                if (isShortAnswer) {
                    qItem.innerHTML = `
                        ${situationHtml}
                        ${questionTextHtml}
                        <div class="tj-written-container">
                            <textarea class="tj-written-input" rows="6" data-q-key="q_${section.index}_${qIdx}" placeholder="Type your answer here..." ${isTestModeLocked ? 'disabled' : ''}>${this.escapeHtml(savedAns)}</textarea>
                        </div>
                    `;
                    const textarea = qItem.querySelector('.tj-written-input');
                    if (textarea && !isTestModeLocked) {
                        textarea.addEventListener('input', (e) => {
                            const val = e.target.value;
                            this.userAnswers[`q_${section.index}_${qIdx}`] = val;
                            this.saveStateToLocalStorage();
                        });
                    }
                } else {
                    const optionsHtml = q.o.map((opt) => {
                        const isChecked = savedAns === opt ? 'checked' : '';
                        let feedbackClass = '';
                        if (isCompleted && !this.testMode && isChecked) {
                            feedbackClass = opt.trim().toLowerCase() === q.a.trim().toLowerCase() ? 'correct' : 'incorrect';
                        }
                        return `
                            <label class="tj-option-label ${feedbackClass}">
                                <input type="radio" name="q-${section.index}-${qIdx}" value="${this.escapeHtml(opt)}" ${isChecked} ${isTestModeLocked ? 'disabled' : ''}>
                                <span>${this.escapeHtml(opt)}</span>
                            </label>
                        `;
                    }).join('');

                    qItem.innerHTML = `
                        ${situationHtml}
                        ${questionTextHtml}
                        <div class="tj-options-list">${optionsHtml}</div>
                    `;

                    if (!isTestModeLocked) {
                        const radioInputs = qItem.querySelectorAll(`input[name="q-${section.index}-${qIdx}"]`);
                        radioInputs.forEach(r => {
                            r.addEventListener('change', (e) => {
                                if (e.target.checked) {
                                    this.userAnswers[`q_${section.index}_${qIdx}`] = e.target.value;
                                    this.saveStateToLocalStorage();
                                    if (!this.testMode) {
                                        qItem.querySelectorAll('.tj-option-label').forEach(lbl => {
                                            lbl.classList.remove('correct', 'incorrect');
                                        });
                                    }
                                }
                            });
                        });
                    }
                }

                sectionCard.appendChild(qItem);
            });
        }

        // Submit Section Button
        const isCompleted = Boolean(this.sectionResults[section.index]?.completed);
        const submitBtn = document.createElement('button');
        submitBtn.type = 'button';
        submitBtn.className = 'tj-btn tj-btn-primary';
        submitBtn.style.alignSelf = 'flex-end';
        submitBtn.style.marginTop = '1em';

        if (this.testMode && isCompleted) {
            submitBtn.disabled = true;
            submitBtn.textContent = 'Section Completed ✓';
            submitBtn.style.background = 'var(--tj-text-muted)';
        } else if (!this.testMode && isCompleted) {
            submitBtn.textContent = this.sections.length > 1 ? `Update Section ${section.index + 1}` : 'Update Test Score';
            submitBtn.onclick = () => this.evaluateActiveSection();
        } else {
            submitBtn.textContent = this.sections.length > 1 ? `Submit Section ${section.index + 1}` : 'Submit Test';
            submitBtn.onclick = () => this.evaluateActiveSection();
        }

        sectionCard.appendChild(submitBtn);
        mainContainer.appendChild(sectionCard);
    }

    playTTS(text, btn) {
        if (!window.speechSynthesis) return;
        window.speechSynthesis.cancel();

        const utterance = new SpeechSynthesisUtterance(text);
        utterance.lang = 'en-US';

        if (this.selectedVoiceName) {
            const voices = window.speechSynthesis.getVoices();
            const voice = voices.find(v => v.name === this.selectedVoiceName);
            if (voice) utterance.voice = voice;
        } else {
            const best = getBestVoice(window.speechSynthesis, 'en-US');
            if (best) utterance.voice = best;
        }

        btn.textContent = '🔊 Playing...';
        utterance.onend = () => {
            btn.textContent = '🔊 Listen to Reading';
        };
        utterance.onerror = () => {
            btn.textContent = '🔊 Listen to Reading';
        };

        window.speechSynthesis.speak(utterance);
    }

    evaluateActiveSection() {
        if (this._isEvaluatingSection) return;
        this._isEvaluatingSection = true;

        const section = this.sections[this.activeSectionIndex];
        if (!section) {
            this._isEvaluatingSection = false;
            return;
        }

        let score = 0;
        let total = 0;

        // Evaluate Multiple Choice (Written questions are excluded from score)
        if (section.questions.length > 0) {
            section.questions.forEach((q, qIdx) => {
                const isShortAnswer = !q.o || q.o.length === 0;
                if (!isShortAnswer) {
                    total++;
                    const selectedVal = (this.userAnswers && this.userAnswers[`q_${section.index}_${qIdx}`]) || '';
                    const isCorrect = selectedVal && selectedVal.trim().toLowerCase() === q.a.trim().toLowerCase();
                    if (isCorrect) {
                        score++;
                    }
                }
            });
        }

        // Evaluate Vocabulary Matching
        if (section.vocabulary.length > 0) {
            section.vocabulary.forEach((v) => {
                total++;
                const vKey = `vocab_${section.index}_${v.word}`;
                const selVal = (this.userAnswers && this.userAnswers[vKey]) || '';
                const isCorrect = selVal && selVal.trim().toLowerCase() === v.def.trim().toLowerCase();
                if (isCorrect) {
                    score++;
                }
            });
        }

        // Evaluate Cloze
        if (section.cloze.length > 0) {
            section.cloze.forEach((clozeData, cIdx) => {
                let clozeIndex = 0;
                const matches = (clozeData.text || '').match(/\*([^*]+)\*/g) || [];
                matches.forEach((m) => {
                    total++;
                    const target = m.replace(/\*/g, '');
                    const cKey = `cloze_${section.index}_${cIdx}_${clozeIndex}`;
                    const val = (this.userAnswers && this.userAnswers[cKey]) || '';
                    const isCorrect = val && val.trim().toLowerCase() === target.trim().toLowerCase();
                    if (isCorrect) {
                        score++;
                    }
                    clozeIndex++;
                });
            });
        }

        const percentage = total > 0 ? score / total : 1.0;
        const passed = percentage >= section.passThreshold;

        // Store result
        this.sectionResults[this.activeSectionIndex] = {
            completed: true,
            passed: passed,
            score: score,
            total: total,
            percentage: Math.round(percentage * 100)
        };

        // Determine next state
        if (passed && this.activeSectionIndex < this.sections.length - 1) {
            this._pendingNextSection = true;
            this.showResultModal(true, percentage, section.passPercentageLabel);
        } else if (!this.testMode && this.activeSectionIndex < this.sections.length - 1) {
            this._pendingNextSection = true;
            this.showResultModal(false, percentage, section.passPercentageLabel);
        } else {
            this._pendingNextSection = false;
            this.testCompleted = true;
            if (!this.completedTimestamp) {
                this.completedTimestamp = new Date().toISOString();
            }
            this.showResultModal(passed, percentage, section.passPercentageLabel);
        }

        this.saveStateToLocalStorage();
    }

    showResultModal(passed, percentageFloat, passLabel) {
        const modal = this.shadowRoot.getElementById('sectionResultModal');
        const icon = this.shadowRoot.getElementById('resultModalIcon');
        const title = this.shadowRoot.getElementById('resultModalTitle');
        const badge = this.shadowRoot.getElementById('resultModalScoreBadge');
        const msg = this.shadowRoot.getElementById('resultModalMessage');
        const continueBtn = this.shadowRoot.getElementById('resultModalContinueBtn');
        const retryBtn = this.shadowRoot.getElementById('resultModalRetryBtn');

        const scorePct = `${Math.round(percentageFloat * 100)}%`;
        badge.textContent = scorePct;

        if (retryBtn) {
            if (!this.testMode && (!passed || percentageFloat < 1)) {
                retryBtn.classList.remove('hidden');
                retryBtn.textContent = '✏️ Fix Mistakes';
            } else {
                retryBtn.classList.add('hidden');
            }
        }

        if (passed) {
            const isZeroThreshold = (passLabel === '0%' || passLabel === '0');
            icon.textContent = '🎉';
            title.textContent = isZeroThreshold ? 'Section Completed!' : 'Section Passed!';
            title.style.color = 'var(--tj-success-color)';
            msg.textContent = isZeroThreshold
                ? `Great job! You completed this section with a score of ${scorePct}.`
                : `Excellent job! You scored ${scorePct}, meeting the required threshold of ${passLabel}.`;
            continueBtn.className = 'tj-btn tj-btn-success';
            continueBtn.textContent = this.testCompleted ? 'View Final Report →' : 'Proceed to Next Section →';
        } else {
            icon.textContent = '📊';
            if (this.testMode) {
                title.textContent = 'Placement Complete';
                title.style.color = 'var(--tj-primary-color)';
                msg.textContent = `You scored ${scorePct}. The required pass score was ${passLabel}. Your assessment is complete.`;
                continueBtn.className = 'tj-btn tj-btn-primary';
                continueBtn.textContent = 'View Final Placement Report →';
            } else {
                title.textContent = 'Section Needs Improvement';
                title.style.color = 'var(--tj-primary-color)';
                msg.textContent = `You scored ${scorePct}. The pass score is ${passLabel}. You can fix your mistakes or proceed.`;
                continueBtn.className = 'tj-btn tj-btn-primary';
                continueBtn.textContent = this.testCompleted ? 'View Final Report →' : 'Proceed to Next Section →';
            }
        }

        if (modal) modal.classList.add('active');
    }

    renderFinalReport() {
        const reportContainer = this.shadowRoot.getElementById('finalReportContainer');
        const mainContainer = this.shadowRoot.getElementById('activeSectionContainer');
        if (!reportContainer) return;

        if (mainContainer) mainContainer.classList.add('hidden');
        reportContainer.classList.remove('hidden');

        const totalScore = this.sectionResults.reduce((sum, r) => sum + (r ? r.score : 0), 0);
        const totalQuestions = this.sectionResults.reduce((sum, r) => sum + (r ? r.total : 0), 0);
        const totalPct = totalQuestions > 0 ? Math.round((totalScore / totalQuestions) * 100) : 0;

        const hasAnyThreshold = this.sections.some(s => (s.passThreshold || 0) > 0);

        let highestPassedTitle = 'Starter Section';
        for (let i = this.sections.length - 1; i >= 0; i--) {
            if (this.sectionResults[i] && this.sectionResults[i].passed && (this.sections[i].passThreshold || 0) > 0) {
                highestPassedTitle = this.sections[i].title;
                break;
            }
        }

        let summaryRows = this.sections.map((sec, idx) => {
            const res = this.sectionResults[idx] || { completed: false, passed: false, score: 0, total: 0, percentage: 0 };
            let statusBadge = '<span class="tj-status-tag locked">LOCKED</span>';
            if (res.completed) {
                if (!sec.passThreshold || sec.passThreshold === 0) {
                    statusBadge = '<span class="tj-status-tag completed">COMPLETED</span>';
                } else {
                    statusBadge = res.passed
                        ? '<span class="tj-status-tag passed">PASSED</span>'
                        : '<span class="tj-status-tag failed">HALTED</span>';
                }
            }

            const passReqLabel = (!sec.passThreshold || sec.passThreshold === 0) ? '-' : sec.passPercentageLabel;

            return `
                <tr>
                    <td style="font-weight: 600;">${this.escapeHtml(sec.title)}</td>
                    <td>${res.score} / ${res.total}</td>
                    <td>${res.percentage}%</td>
                    <td>${passReqLabel}</td>
                    <td>${statusBadge}</td>
                </tr>
            `;
        }).join('');

        const allWrittenQuestions = [];
        this.sections.forEach(sec => {
            sec.questions.forEach((q, qIdx) => {
                if (!q.o || q.o.length === 0) {
                    allWrittenQuestions.push({
                        q: q.q,
                        ans: (this.userAnswers && this.userAnswers[`q_${sec.index}_${qIdx}`]) || '-'
                    });
                }
            });
        });

        let writtenAnswersHTML = '';
        let writtenNoteHTML = '';
        if (allWrittenQuestions.length > 0) {
            writtenNoteHTML = `<div class="tj-score-note-written">*Written answers are not included in the score.</div>`;
            const qaItems = allWrittenQuestions.map(item => `
                <div class="tj-written-qa">
                    <div class="tj-written-question">Q: ${this.escapeHtml(item.q)}</div>
                    <div class="tj-written-answer">A: ${this.escapeHtml(item.ans)}</div>
                </div>
            `).join('');
            writtenAnswersHTML = `
                <div class="tj-written-answers-section">
                    <div class="tj-written-answers-title">Written Answers (To Be Graded Manually)</div>
                    ${qaItems}
                </div>
            `;
        }

        if (!this.completedTimestamp) {
            this.completedTimestamp = new Date().toISOString();
        }
        let completedDate = '';
        try {
            completedDate = new Date(this.completedTimestamp).toLocaleString([], {
                year: 'numeric',
                month: 'short',
                day: 'numeric',
                hour: '2-digit',
                minute: '2-digit'
            });
        } catch (e) {
            completedDate = new Date().toLocaleString();
        }

        const scoreBadgeContent = hasAnyThreshold
            ? `YOUR SCORE: ${highestPassedTitle.toUpperCase()}`
            : `YOUR SCORE: ${totalScore} / ${totalQuestions} (${totalPct}%)`;

        const initialStudentSummaryHtml = this._formatReportStudentSummaryHtml(
            this.studentInfo?.nickname,
            this.studentInfo?.studentId,
            this.studentInfo?.homeroom
        );

        // UNIFIED SUBMISSION CARD: Student information and submit code are entered in the SAME place
        let submissionCardHTML = '';
        if (this.hasSubmitted) {
            // IMMUTABLE LOCKED STATE: Once sent / verified, student information cannot be edited under any circumstances
            const isScreenshot = Boolean(this._submittedViaScreenshot);
            submissionCardHTML = `
                <div class="tj-submission-card tj-verified-card">
                    <div class="tj-submission-header">
                        <span class="tj-verified-icon">🔒</span>
                        <div>
                            <div class="tj-verified-name">
                                ${this.escapeHtml(this.studentInfo.nickname)}
                                <span class="tj-verified-id">(${this.escapeHtml(this.studentInfo.studentId)})</span>
                                ${this.studentInfo.homeroom ? `<span class="tj-verified-homeroom">• Class ${this.escapeHtml(this.studentInfo.homeroom)}</span>` : ''}
                            </div>
                            <div class="tj-report-timestamp">📅 Completed: ${completedDate}</div>
                        </div>
                    </div>
                    <div class="tj-verified-status">
                        ${isScreenshot 
                            ? '📸 Report card verified! Take a screenshot of this summary to send to your teacher. / แคปหน้าจอผลการเรียนนี้ส่งให้ครูผู้สอน'
                            : (this.hasValidSubmissionUrl
                                ? '✓ Score report successfully submitted and recorded.'
                                : '✓ Score report verified via code (no online spreadsheet URL configured).')}
                    </div>
                    ${!this.testMode ? `
                    <div class="tj-resubmit-row">
                        <span class="tj-resubmit-hint">Student identity is permanently locked to <strong>${this.escapeHtml(this.studentInfo.nickname)}</strong>. You can fix mistakes and resubmit updated scores anytime.</span>
                        <button id="resubmitResultsBtn" class="tj-btn tj-btn-primary" type="button">
                            ${isScreenshot ? '📸 Update Score for Screenshot' : '📤 Resubmit Updated Score'}
                        </button>
                    </div>
                    <div id="submitStatusMsg" class="tj-error-msg hidden" style="margin-top: 0.5em;"></div>
                    ` : `
                    <div class="tj-testmode-locked-note">
                        🔒 Test mode assessment completed. Submission is final.
                    </div>
                    `}
                </div>
            `;
        } else {
            // UNIFIED ENTRY FORM: Nickname, Student ID, Homeroom, and Submit Code for BOTH practice/formative and test modes
            submissionCardHTML = `
                <div class="tj-submission-card">
                    <div class="tj-submission-header">
                        <span class="tj-submission-icon">📝</span>
                        <div>
                            <h4 style="margin: 0; color: var(--tj-text-main); font-size: 1.1em;">
                                ${this.testMode ? 'Test Assessment Submission' : 'Practice / Formative Assessment Submission'}
                            </h4>
                            <p style="margin: 0; font-size: 0.85em; color: var(--tj-text-muted);">
                                Enter your details and the Submit Code provided by your teacher. If no code was provided, you can simply take a screenshot!
                            </p>
                        </div>
                    </div>
                    <div class="tj-form-row" style="margin-top: 0.75em;">
                        <div class="tj-form-group" style="flex: 1;">
                            <label class="tj-form-label" for="submitNicknameInput">Student Nickname *</label>
                            <input type="text" id="submitNicknameInput" class="tj-input" placeholder="e.g. Jake" value="${this.escapeHtml(this.studentInfo?.nickname || '')}" autocomplete="one-time-code" data-lpignore="true">
                        </div>
                        <div class="tj-form-group" style="flex: 1;">
                            <label class="tj-form-label" for="submitStudentIdInput">Student ID *</label>
                            <input type="text" id="submitStudentIdInput" class="tj-input" placeholder="e.g. 01" value="${this.escapeHtml(this.studentInfo?.studentId || '')}" autocomplete="one-time-code" data-lpignore="true">
                        </div>
                        <div class="tj-form-group" style="flex: 1;">
                            <label class="tj-form-label" for="submitHomeroomInput">Homeroom</label>
                            <input type="text" id="submitHomeroomInput" class="tj-input" placeholder="e.g. 1/1" value="${this.escapeHtml(this.studentInfo?.homeroom || '')}" autocomplete="one-time-code" data-lpignore="true">
                        </div>
                    </div>
                    <div class="tj-form-group" style="margin-top: 0.75em;">
                        <label class="tj-form-label" for="submitTeacherCodeInput">Submit Code (same as Start Code, if provided)</label>
                        <input type="text" id="submitTeacherCodeInput" class="tj-submission-input" placeholder="Enter Submit Code (e.g. 1234)" autocomplete="one-time-code" data-lpignore="true">
                    </div>
                    <div class="tj-submission-actions">
                        <button id="submitResultsBtn" class="tj-btn tj-btn-primary" type="button">
                            📤 Submit Score / ส่งคะแนน
                        </button>
                        <button id="verifyScreenshotBtn" class="tj-btn-screenshot" type="button">
                            📸 Just Take Screenshot (No Code Required) / แคปหน้าจอเท่านั้น
                        </button>
                    </div>
                    <div id="submitStatusMsg" class="tj-error-msg hidden" style="margin-top: 0.5em;"></div>
                </div>
            `;
        }

        reportContainer.innerHTML = `
            <h3 class="tj-h3" style="font-size: 1.6em; margin: 0; color: var(--tj-text-main);">Test Summary</h3>
            <div class="tj-report-score-header">
                <div class="tj-final-score-badge">${scoreBadgeContent}</div>
                <div id="reportStudentSummary" class="tj-report-student-summary${initialStudentSummaryHtml ? '' : ' hidden'}">
                    ${initialStudentSummaryHtml}
                </div>
            </div>
            <p style="color: var(--tj-text-muted); max-width: 600px; margin: 0;">
                Based on your test performance, your score has been evaluated and verified.
            </p>
            <table class="tj-summary-table">
                <thead>
                    <tr>
                        <th>Section</th>
                        <th>Score</th>
                        <th>Accuracy</th>
                        <th>Pass Req</th>
                        <th>Status</th>
                    </tr>
                </thead>
                <tbody>
                    ${summaryRows}
                </tbody>
            </table>
            ${writtenAnswersHTML}
            ${writtenNoteHTML}

            ${submissionCardHTML}

            ${this.testMode ? `
            <div class="tj-teacher-retest-card">
                <div class="tj-teacher-retest-header">
                    <span class="tj-teacher-icon">🔐</span>
                    <div>
                        <h4 class="tj-teacher-retest-title">Teacher Re-Test Authorization / สำหรับครูผู้สอน</h4>
                        <p class="tj-teacher-retest-desc">Enter the Teacher Code to authorize a full re-test for this student. All questions and scores will reset, while student information is retained.</p>
                    </div>
                </div>
                <div class="tj-teacher-retest-controls">
                    <input type="password" id="reportTeacherCodeInput" class="tj-input" placeholder="Enter Teacher Code" autocomplete="off" data-lpignore="true">
                    <button id="reportRetestBtn" class="tj-btn tj-btn-restart" type="button">🔄 Allow Re-Test / อนุญาตให้สอบใหม่</button>
                </div>
                <div id="reportTeacherCodeError" class="tj-error-msg hidden">Invalid Teacher Code.</div>
            </div>
            ` : ''}

            <div class="tj-screenshot-banner">
                <span class="tj-screenshot-icon">📸</span>
                <span>${this.hasValidSubmissionUrl ? 'Alternatively, take' : 'Take'} a screenshot of this summary table to send to your teacher. / แคปหน้าจอผลการเรียนนี้ส่งให้ครูผู้สอน</span>
            </div>

            ${!this.testMode ? `
            <div class="tj-report-actions">
                <button id="reviewAndFixBtn" class="tj-btn tj-btn-primary" type="button" style="display: inline-flex; align-items: center; gap: 0.5em;">
                    ✏️ Review & Fix Mistakes / แก้ไขข้อผิดพลาด
                </button>
                <button id="clearAndRetakeBtn" class="tj-btn-restart" type="button">
                    🔄 Clear Cache & Start Again / ล้างข้อมูลและเริ่มใหม่
                </button>
            </div>
            ` : ''}
        `;

        const submitBtn = reportContainer.querySelector('#submitResultsBtn');
        const verifyScreenshotBtn = reportContainer.querySelector('#verifyScreenshotBtn');
        const codeInput = reportContainer.querySelector('#submitTeacherCodeInput');
        const resubmitBtn = reportContainer.querySelector('#resubmitResultsBtn');

        if (submitBtn) {
            submitBtn.onclick = () => this.submitScoreReport(false);
        }
        if (verifyScreenshotBtn) {
            verifyScreenshotBtn.onclick = () => this.submitScoreReport(true);
        }
        if (codeInput) {
            codeInput.onkeydown = (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    this.submitScoreReport(false);
                }
            };
        }
        if (resubmitBtn) {
            resubmitBtn.onclick = () => this.submitScoreReport(Boolean(this._submittedViaScreenshot));
        }

        if (!this.hasSubmitted) {
            const studentSummaryElem = reportContainer.querySelector('#reportStudentSummary');
            const nicknameInput = reportContainer.querySelector('#submitNicknameInput');
            const studentIdInput = reportContainer.querySelector('#submitStudentIdInput');
            const homeroomInput = reportContainer.querySelector('#submitHomeroomInput');

            const syncStudentSummary = () => {
                if (!studentSummaryElem) return;
                const html = this._formatReportStudentSummaryHtml(
                    nicknameInput ? nicknameInput.value : this.studentInfo?.nickname,
                    studentIdInput ? studentIdInput.value : this.studentInfo?.studentId,
                    homeroomInput ? homeroomInput.value : this.studentInfo?.homeroom
                );
                studentSummaryElem.innerHTML = html;
                studentSummaryElem.classList.toggle('hidden', !html);
            };

            [nicknameInput, studentIdInput, homeroomInput].forEach((input) => {
                if (input) {
                    input.addEventListener('input', syncStudentSummary);
                }
            });
        }

        if (this.testMode) {
            const reportRetestBtn = reportContainer.querySelector('#reportRetestBtn');
            const reportTeacherCodeInput = reportContainer.querySelector('#reportTeacherCodeInput');
            const reportTeacherCodeError = reportContainer.querySelector('#reportTeacherCodeError');

            if (reportRetestBtn) {
                const handleReportRetest = () => {
                    const code = reportTeacherCodeInput ? reportTeacherCodeInput.value.trim() : '';
                    if (this.validateTeacherCode(code)) {
                        if (reportTeacherCodeError) reportTeacherCodeError.classList.add('hidden');
                        if (reportTeacherCodeInput) reportTeacherCodeInput.value = '';
                        this.allowRetest({ preserveStudentInfo: true });
                    } else {
                        if (reportTeacherCodeError) {
                            reportTeacherCodeError.textContent = '❌ Invalid Teacher Code. Required to authorize re-test.';
                            reportTeacherCodeError.classList.remove('hidden');
                        }
                    }
                };

                reportRetestBtn.onclick = handleReportRetest;
                if (reportTeacherCodeInput) {
                    reportTeacherCodeInput.onkeydown = (e) => {
                        if (e.key === 'Enter') {
                            e.preventDefault();
                            handleReportRetest();
                        }
                    };
                }
            }
        }

        const reviewBtn = reportContainer.querySelector('#reviewAndFixBtn');
        if (reviewBtn) {
            reviewBtn.onclick = () => {
                this.testCompleted = false;
                const firstImperfection = this.sectionResults.findIndex(r => !r || !r.passed || r.percentage < 100);
                this.activeSectionIndex = firstImperfection !== -1 ? firstImperfection : 0;
                this.renderTestUI();
                this.scrollIntoView({ behavior: 'smooth', block: 'start' });
            };
        }

        const clearBtn = reportContainer.querySelector('#clearAndRetakeBtn');
        if (clearBtn) {
            clearBtn.onclick = () => {
                if (window.confirm('Are you sure you want to clear your saved score and start again?')) {
                    this.resetTest();
                }
            };
        }

        this.updateTeacherHeaderButton();
        this.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }

    async submitScoreReport(isScreenshotOnly = false, bypassConfirm = false) {
        const nicknameElem = this.shadowRoot.getElementById('submitNicknameInput');
        const studentIdElem = this.shadowRoot.getElementById('submitStudentIdInput');
        const homeroomElem = this.shadowRoot.getElementById('submitHomeroomInput');
        const codeInput = this.shadowRoot.getElementById('submitTeacherCodeInput');

        let nickname = (this.studentInfo?.nickname || '').trim();
        let studentId = (this.studentInfo?.studentId || '').trim();
        let homeroom = (this.studentInfo?.homeroom || '').trim();

        // If not already submitted, read from form inputs
        if (!this.hasSubmitted) {
            if (nicknameElem) nickname = nicknameElem.value.trim();
            if (studentIdElem) studentId = studentIdElem.value.trim();
            if (homeroomElem) homeroom = homeroomElem.value.trim();
        }
        // If already submitted, student identity is permanently locked to prevent sending under a friend's name

        const enteredCode = codeInput ? codeInput.value.trim() : (this._lastEnteredSubmitCode || '');

        const msgElem = this.shadowRoot.getElementById('submitStatusMsg');
        const submitBtn = this.shadowRoot.getElementById('submitResultsBtn') || 
                          this.shadowRoot.getElementById('verifyScreenshotBtn') || 
                          this.shadowRoot.getElementById('resubmitResultsBtn');

        if (this.isSubmitting) return;
        if (this.testMode && this.hasSubmitted) return;

        // In practice / non-test mode, prompt student to confirm if they have already submitted
        if (!bypassConfirm && !this.testMode && this.hasSubmitted && !isScreenshotOnly) {
            this._pendingResubmitScreenshot = isScreenshotOnly;
            const resubmitModal = this.shadowRoot.getElementById('resubmitConfirmModal');
            if (resubmitModal) {
                resubmitModal.classList.add('active');
                return;
            }
        }

        if (!nickname || !studentId) {
            if (msgElem) {
                msgElem.classList.remove('hidden');
                msgElem.style.color = 'var(--tj-error-color)';
                msgElem.textContent = '⚠️ Student Nickname and Student ID are required before continuing.';
            }
            return;
        }

        // Submitting via code (works for BOTH practice/formative assessments and tests)
        if (!isScreenshotOnly) {
            const configuredCode = (this.submitCode || '').trim().toLowerCase();
            // If teacher configured a submit code:
            if (configuredCode) {
                if (!enteredCode) {
                    if (msgElem) {
                        msgElem.classList.remove('hidden');
                        msgElem.style.color = 'var(--tj-primary-color)';
                        msgElem.textContent = 'ℹ️ Submit Code required to submit score. If your teacher did not provide a code, click "Just Take Screenshot" instead.';
                    }
                    return;
                }
                const cleanEntered = enteredCode.toLowerCase();
                const matchesSubmit = cleanEntered === configuredCode;
                const matchesTeacher = cleanEntered === (this.teacherCode || '').trim().toLowerCase();
                const matchesStart = cleanEntered === (this.startCode || '').trim().toLowerCase();

                if (!matchesSubmit && !matchesTeacher && !matchesStart) {
                    if (msgElem) {
                        msgElem.classList.remove('hidden');
                        msgElem.style.color = 'var(--tj-error-color)';
                        msgElem.textContent = '❌ Invalid Submit Code. If your teacher did not provide a code, click "Just Take Screenshot" instead.';
                    }
                    return;
                }
            }
        }

        this.isSubmitting = true;
        this._lastEnteredSubmitCode = enteredCode;
        this._submittedViaScreenshot = isScreenshotOnly;
        if (msgElem) msgElem.classList.add('hidden');
        const originalBtnHtml = submitBtn ? submitBtn.innerHTML : '';
        if (submitBtn) {
            submitBtn.disabled = true;
            submitBtn.innerHTML = '<span class="tj-spinner"></span>Saving...';
        }

        // Lock studentInfo permanently once sent
        this.studentInfo = { nickname, studentId, homeroom };
        this._isEditingStudentInfo = false;
        this.saveStateToLocalStorage();

        const totalScore = this.sectionResults.reduce((sum, r) => sum + (r ? r.score : 0), 0);
        const totalQuestions = this.sectionResults.reduce((sum, r) => sum + (r ? r.total : 0), 0);

        if (!isScreenshotOnly) {
            const payload = {
                quizName: this.activityTitle,
                nickname: nickname,
                homeroom: homeroom,
                studentId: studentId,
                score: totalScore,
                total: totalQuestions,
                writtenAnswers: this.getWrittenAnswersString(),
                timestamp: new Date().toISOString(),
                teacherCode: enteredCode,
                mode: this.testMode ? 'test' : 'practice'
            };

            const rawSubmissionUrl = this.submissionUrl || resolveComponentParams(this).submissionUrl;
            let submissionUrl = (rawSubmissionUrl || '').trim();

            if (!this._isValidSubmissionUrl(submissionUrl) && typeof this.resolveSubmissionUrl === 'function') {
                try {
                    const resolvedUrl = await this.resolveSubmissionUrl();
                    if (this._isValidSubmissionUrl(resolvedUrl)) {
                        submissionUrl = resolvedUrl.trim();
                        this.submissionUrl = submissionUrl;
                        this.setAttribute('submission-url', submissionUrl);
                    }
                } catch (err) {
                    console.error('Failed to resolve submission URL on demand:', err);
                }
            }

            if (this._isValidSubmissionUrl(submissionUrl)) {
                try {
                    const body = JSON.stringify(payload);
                    const fetchOptions = {
                        method: 'POST',
                        mode: 'no-cors',
                        body
                    };
                    if (body.length < 60000) {
                        fetchOptions.keepalive = true;
                    }
                    await fetch(submissionUrl, fetchOptions);
                } catch (err) {
                    console.error('Score submission failed:', err, payload);
                    this.isSubmitting = false;
                    if (submitBtn) {
                        submitBtn.disabled = false;
                        submitBtn.innerHTML = originalBtnHtml;
                    }
                    if (msgElem) {
                        msgElem.classList.remove('hidden');
                        msgElem.style.color = 'var(--tj-error-color)';
                        msgElem.textContent = '❌ Network error: Could not send score to the spreadsheet. Please try again or take a screenshot.';
                    }
                    return;
                }
            } else if (this.requiresSubmissionUrl) {
                console.warn('Submission blocked: required teacher submission URL is unavailable.', payload);
                this.isSubmitting = false;
                if (submitBtn) {
                    submitBtn.disabled = false;
                    submitBtn.innerHTML = originalBtnHtml;
                }
                if (msgElem) {
                    msgElem.classList.remove('hidden');
                    msgElem.style.color = 'var(--tj-error-color)';
                    msgElem.textContent = '❌ Could not load the teacher submission URL. Please check your internet connection and tap Submit again, or take a screenshot.';
                }
                return;
            } else {
                console.log(`[${this.testMode ? 'Test' : 'Practice'}] Score report logged via code (no submission URL):`, payload);
            }
        }

        this.hasSubmitted = true;
        this.isSubmitting = false;
        this.saveStateToLocalStorage();
        this.renderFinalReport();
    }

    _formatReportStudentSummaryHtml(nickname, studentId, homeroom) {
        const cleanName = (nickname || '').trim();
        const cleanId = (studentId || '').trim();
        const cleanHomeroom = (homeroom || '').trim();
        if (!cleanName && !cleanId && !cleanHomeroom) return '';

        const icon = this.hasSubmitted ? '🔒' : '👤';
        const parts = [];
        if (cleanName) parts.push(`<span class="tj-report-student-name">${this.escapeHtml(cleanName)}</span>`);
        if (cleanId) parts.push(`<span class="tj-report-student-id">#${this.escapeHtml(cleanId)}</span>`);
        if (cleanHomeroom) parts.push(`<span class="tj-report-student-homeroom">• Class ${this.escapeHtml(cleanHomeroom)}</span>`);
        return `<span class="tj-report-student-icon" aria-hidden="true">${icon}</span>${parts.join(' ')}`;
    }

    escapeHtml(str) {
        if (!str) return '';
        return String(str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#039;');
    }

    formatInstructions(str) {
        if (!str) return '';
        let escaped = this.escapeHtml(str);
        escaped = escaped.replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>');
        escaped = escaped.replace(/\*(.*?)\*/g, '<em>$1</em>');
        escaped = escaped.replace(/^(Directions|Instructions|Direction|Instruction):/i, '<strong>$1:</strong>');
        return escaped.replace(/\n/g, '<br>');
    }

    shuffleArray(arr) {
        for (let i = arr.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [arr[i], arr[j]] = [arr[j], arr[i]];
        }
    }

    getWrittenAnswersString() {
        const shortAnswerPairs = [];
        this.sections.forEach((sec) => {
            sec.questions.forEach((q, qIdx) => {
                const isShortAnswer = !q.o || q.o.length === 0;
                if (isShortAnswer) {
                    const ans = (this.userAnswers && this.userAnswers[`q_${sec.index}_${qIdx}`]) || '';
                    shortAnswerPairs.push(`Q: ${q.q}\nA: ${ans}`);
                }
            });
        });

        const baseString = shortAnswerPairs.join('\n\n');
        const tabAwayNote = (this.testMode && this.tabAwayCount > 0)
            ? `[Tab Away Count: ${this.tabAwayCount}]`
            : '';

        if (!tabAwayNote) return baseString;
        return baseString ? `${baseString}\n\n${tabAwayNote}` : tabAwayNote;
    }

    getStorageKey() {
        return `tj_test_${location.pathname}_${this.activityTitle.replace(/\s+/g, '_')}`;
    }

    saveStateToLocalStorage() {
        const data = {
            activeSectionIndex: this.activeSectionIndex,
            sectionResults: this.sectionResults,
            testCompleted: this.testCompleted,
            tabAwayCount: this.tabAwayCount,
            testUnlocked: this.testUnlocked,
            isVisibilityLocked: this.isVisibilityLocked,
            userAnswers: this.userAnswers,
            studentInfo: this.studentInfo,
            completedTimestamp: this.completedTimestamp,
            hasSubmitted: this.hasSubmitted,
            submittedViaScreenshot: this._submittedViaScreenshot,
            lastEnteredSubmitCode: this._lastEnteredSubmitCode || ''
        };
        try {
            localStorage.setItem(this.getStorageKey(), JSON.stringify(data));
        } catch (e) {}
    }

    loadStateFromLocalStorage() {
        try {
            const raw = localStorage.getItem(this.getStorageKey()) || localStorage.getItem(`tj_progressive_test_${location.pathname}_${this.activityTitle.replace(/\s+/g, '_')}`);
            return raw ? JSON.parse(raw) : null;
        } catch (e) {
            return null;
        }
    }

    restoreState(saved) {
        if (!saved) return;
        const maxIdx = Math.max(0, this.sections.length - 1);
        this.activeSectionIndex = Math.max(0, Math.min(saved.activeSectionIndex || 0, maxIdx));
        if (Array.isArray(saved.sectionResults)) {
            this.sectionResults = this.sections.map((_, idx) =>
                saved.sectionResults[idx] || { completed: false, passed: false, score: 0, total: 0, percentage: 0 }
            );
        }
        this.testCompleted = saved.testCompleted || false;
        this.tabAwayCount = saved.tabAwayCount || 0;
        this.testUnlocked = saved.testUnlocked || false;
        this.isVisibilityLocked = Boolean(saved.isVisibilityLocked);
        this.userAnswers = saved.userAnswers || {};
        this.studentInfo = saved.studentInfo || { nickname: '', studentId: '', homeroom: '' };
        this.completedTimestamp = saved.completedTimestamp || null;
        this.hasSubmitted = saved.hasSubmitted || false;
        this._submittedViaScreenshot = saved.submittedViaScreenshot || false;
        this._lastEnteredSubmitCode = saved.lastEnteredSubmitCode || '';

        if (this.testMode && !this.testCompleted) {
            if (this.testUnlocked && this.hasRequiredStudentInfo()) {
                if (!this.isVisibilityLocked) {
                    this.tabAwayCount++;
                }
                this.updateTabAwayBanner();
                this.lockTeacherOverlay();
                this.saveStateToLocalStorage();
            } else {
                this.testUnlocked = false;
                this.lockStartOverlay();
            }
        } else {
            this.updateTabAwayBanner();
            this.updateSecurityState();
        }

        this.renderTestUI();
        if (this.testCompleted) {
            this.renderFinalReport();
        }
    }

    resetTest() {
        localStorage.removeItem(this.getStorageKey());
        localStorage.removeItem(`tj_progressive_test_${location.pathname}_${this.activityTitle.replace(/\s+/g, '_')}`);
        this.activeSectionIndex = 0;
        this.testCompleted = false;
        this.tabAwayCount = 0;
        this.testUnlocked = false;
        this.isVisibilityLocked = false;
        this._clearPendingBlurLock();
        this.userAnswers = {};
        this.studentInfo = { nickname: '', studentId: '', homeroom: '' };
        this.completedTimestamp = null;
        this._isEditingStudentInfo = false;
        this._isEvaluatingSection = false;
        this._pendingNextSection = false;
        this.hasSubmitted = false;
        this._submittedViaScreenshot = false;
        this._lastEnteredSubmitCode = '';
        this.isSubmitting = false;
        this.sectionResults = this.sections.map(() => ({ completed: false, passed: false, score: 0, total: 0, percentage: 0 }));

        const finalReport = this.shadowRoot.getElementById('finalReportContainer');
        if (finalReport) {
            finalReport.innerHTML = '';
            finalReport.classList.add('hidden');
        }

        const activeContainer = this.shadowRoot.getElementById('activeSectionContainer');
        if (activeContainer) {
            activeContainer.classList.remove('hidden');
        }

        const modal = this.shadowRoot.getElementById('sectionResultModal');
        if (modal) modal.classList.remove('active');

        const teacherOverlay = this.shadowRoot.getElementById('teacherLockOverlay');
        if (teacherOverlay) teacherOverlay.classList.remove('active');

        const authModal = this.shadowRoot.getElementById('teacherAuthModal');
        if (authModal) authModal.classList.remove('active');

        const resubmitModal = this.shadowRoot.getElementById('resubmitConfirmModal');
        if (resubmitModal) resubmitModal.classList.remove('active');

        const modalTeacherCodeInput = this.shadowRoot.getElementById('modalTeacherCodeInput');
        const modalTeacherCodeError = this.shadowRoot.getElementById('modalTeacherCodeError');
        if (modalTeacherCodeInput) modalTeacherCodeInput.value = '';
        if (modalTeacherCodeError) modalTeacherCodeError.classList.add('hidden');

        // Reset input fields in startLockOverlay
        const startNicknameInput = this.shadowRoot.getElementById('startNicknameInput');
        const startStudentIdInput = this.shadowRoot.getElementById('startStudentIdInput');
        const startHomeroomInput = this.shadowRoot.getElementById('startHomeroomInput');
        const startCodeInput = this.shadowRoot.getElementById('startCodeInput');
        const startCodeError = this.shadowRoot.getElementById('startCodeError');
        if (startNicknameInput) startNicknameInput.value = '';
        if (startStudentIdInput) startStudentIdInput.value = '';
        if (startHomeroomInput) startHomeroomInput.value = '';
        if (startCodeInput) startCodeInput.value = '';
        if (startCodeError) startCodeError.classList.add('hidden');

        this.updateTabAwayBanner();
        this.lockStartOverlay();
        this.renderTestUI();
        this.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }

    _isValidSubmissionUrl(url) {
        const trimmed = (url || '').trim();
        return Boolean(trimmed) && !trimmed.includes('YOUR_GAS_URL') && !trimmed.includes('YOUR_SCRIPT_ID');
    }

    get requiresSubmissionUrl() {
        return this.hasAttribute('require-submission-url') || typeof this.resolveSubmissionUrl === 'function';
    }

    get hasValidSubmissionUrl() {
        const url = this.submissionUrl || resolveComponentParams(this).submissionUrl || '';
        return this._isValidSubmissionUrl(url);
    }
}

if (!customElements.get('tj-test')) {
    customElements.define('tj-test', TjTest);
}
if (!customElements.get('tj-progressive-test')) {
    customElements.define('tj-progressive-test', class extends TjTest {});
}
if (!customElements.get('progressive-test')) {
    customElements.define('progressive-test', class extends TjTest {});
}
if (!customElements.get('test-element')) {
    customElements.define('test-element', class extends TjTest {});
}

export default TjTest;
