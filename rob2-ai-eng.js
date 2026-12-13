// ============================================================================
// Global State & Configuration Variables
// ============================================================================

// Stores the user's Gemini API key and selected model identifiers for extraction and assessment tasks.
let apiKey = "";
let selectedExtractionModel = "gemini-3.5-flash"; 
let selectedAssessmentModel = "gemini-3.1-pro-preview"; 
        
// Boolean flags tracking whether the required and optional PDF files have been loaded into memory.
let isGuidanceLoaded = false;
let isStudyLoaded = false;
let isProtocolLoaded = false;

// Base64-encoded string representations of the uploaded PDFs for inline transmission to the Gemini API.
let guidancePdfBase64 = "";
let studyPdfBase64 = "";
let protocolPdfBase64 = "";

// Data structures for full-text search and spatial mapping of text within the rendered PDF:
// - allCharsString: A single concatenated, normalized string of all alphanumeric characters in the study PDF.
// - charToItemMap: Maps each character index in `allCharsString` back to its corresponding PDF text item object.
// - globalItemList: Stores all extracted text items along with their page numbers and viewport (x, y) coordinates.
let allCharsString = ""; 
let charToItemMap = [];  
let globalItemList = []; 

// Dictionary storing extracted signaling questions grouped by domain number (1-5) and question ID (e.g., "1.1").
let signalingQuestionsMap = {};

// Tracks numerical risk-of-bias scores for each domain and the overall summary (0 = Low, -1 = Some concerns, -2 = High, null = Unassessed).
let domainScores = {
    1: null, 2: null, 3: null, 4: null, 5: null, 'summary': null
};

// Configure PDF.js worker script source for background PDF parsing and rendering.
pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

// ============================================================================
// Core Utility Functions (API Networking, Sanitization, JSON Parsing)
// ============================================================================

/**
 * Sends a POST request to the Gemini API with automatic exponential backoff retry logic.
 * Handles transient network or rate-limit errors while respecting AbortController signals.
 */
async function fetchGeminiWithRetry(url, payload, maxRetries = 5, signal = null) {
    // Exponential backoff delay intervals in milliseconds (2s, 4s, 8s, 15s, 30s).
    const delays = [2000, 4000, 8000, 15000, 30000];
    for (let i = 0; i < maxRetries; i++) {
        try {
            const response = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
                signal: signal 
            });
            // Check for non-2xx HTTP status codes and throw detailed error messages.
            if (!response.ok) {
                const errBody = await response.text();
                throw new Error(`HTTP ${response.status}: ${errBody}`);
            }
            return await response.json();
        } catch (error) {
            // Immediately rethrow if the operation was intentionally aborted by the caller.
            if (error.name === 'AbortError') {
                throw error;
            }
            console.warn(`API Attempt ${i + 1} failed:`, error.message);
            // If all retry attempts are exhausted, propagate the error upward.
            if (i === maxRetries - 1) throw error;
            // Pause execution for the current backoff duration before retrying.
            await new Promise(r => setTimeout(r, delays[i]));
        }
    }
}

/**
 * Sanitizes a string by replacing special HTML characters with their corresponding HTML entities
 * to prevent Cross-Site Scripting (XSS) when injecting dynamic text into innerHTML.
 */
function escapeHTML(str) {
    return str.replace(/[&<>'"]/g, tag => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;'
    }[tag] || tag));
}
		
/**
 * Cleans and parses raw text output from an LLM into a valid JavaScript object.
 * Strips reasoning tags (<think>...</think>), Markdown code fences, and extraneous conversational text.
 */
function parseSafeJSON(text) {
    if (!text) return null;
    // Remove hidden reasoning blocks (e.g., from thinking models) and Markdown JSON wrappers.
    let cleanText = text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
    cleanText = cleanText.replace(/```json/gi, '').replace(/```/g, '').trim();
    
    // Locate the outermost JSON object `{}` or array `[]` boundaries to isolate valid JSON.
    const firstBrace = cleanText.indexOf('{');
    const firstBracket = cleanText.indexOf('[');
    let startIdx = -1;
    if (firstBrace !== -1 && firstBracket !== -1) startIdx = Math.min(firstBrace, firstBracket);
    else startIdx = Math.max(firstBrace, firstBracket);

    const lastBrace = cleanText.lastIndexOf('}');
    const lastBracket = cleanText.lastIndexOf(']');
    const endIdx = Math.max(lastBrace, lastBracket);

    // Slice out only the valid JSON substring if boundaries were found.
    if (startIdx !== -1 && endIdx !== -1 && endIdx >= startIdx) {
        cleanText = cleanText.substring(startIdx, endIdx + 1);
    }
    
    try {
        return JSON.parse(cleanText);
    } catch (e) {
        console.error("JSON Parse Error:", e, "Cleaned text:", cleanText);
        throw e;
    }
}		

// ============================================================================
// Application Initialization & DOM Event Listeners
// ============================================================================

document.addEventListener('DOMContentLoaded', () => {
    // Retrieve persisted API credentials and model preferences from browser localStorage.
    const savedKey = localStorage.getItem('rob2_gemini_api_key');
    const savedExtractionModel = localStorage.getItem('rob2_gemini_extraction_model');
    const savedAssessmentModel = localStorage.getItem('rob2_gemini_assessment_model');
    
    const keyInputEl = document.getElementById('api-key-input');
    const extSelectEl = document.getElementById('model-select-extraction'); 
    const assSelectEl = document.getElementById('model-select-assessment'); 
    
    // Prioritize localStorage API key, falling back to any hardcoded HTML value attribute (used in exported standalone apps).
    if (savedKey) {
        apiKey = savedKey;
    } else if (keyInputEl && keyInputEl.getAttribute('value')) {
        apiKey = keyInputEl.getAttribute('value'); 
    }
    
    if (apiKey && keyInputEl) {
        keyInputEl.value = apiKey;
    }

    // Determine initial extraction model: check pre-selected HTML option -> localStorage -> default dropdown value.
    const htmlSelectedExt = extSelectEl ? extSelectEl.querySelector('option[selected]') : null;
    if (htmlSelectedExt) {
        selectedExtractionModel = htmlSelectedExt.value;
    } else if (savedExtractionModel) {
        selectedExtractionModel = savedExtractionModel;
    } else if (extSelectEl && extSelectEl.value) {
        selectedExtractionModel = extSelectEl.value;
    }

    // Determine initial assessment model using the same priority order.
    const htmlSelectedAss = assSelectEl ? assSelectEl.querySelector('option[selected]') : null;
    if (htmlSelectedAss) {
        selectedAssessmentModel = htmlSelectedAss.value;
    } else if (savedAssessmentModel) {
        selectedAssessmentModel = savedAssessmentModel;
    } else if (assSelectEl && assSelectEl.value) {
        selectedAssessmentModel = assSelectEl.value;
    }
    
    // Synchronize the UI dropdowns with the resolved model values.
    setSelectValueSafely(extSelectEl, selectedExtractionModel);
    setSelectValueSafely(assSelectEl, selectedAssessmentModel);

    // Bind custom styled buttons to trigger hidden `<input type="file">` dialogs.
    // Clearing `.value` beforehand ensures the `change` event fires even if the same file is re-selected.
    document.getElementById('btn-read-guidance').addEventListener('click', () => {
        document.getElementById('input-guidance').value = ''; 
        document.getElementById('input-guidance').click();
    });

    document.getElementById('btn-open-study').addEventListener('click', () => {
        document.getElementById('input-study').value = ''; 
        document.getElementById('input-study').click();
    });

    document.getElementById('btn-read-protocol').addEventListener('click', () => {
        document.getElementById('input-protocol').value = ''; 
        document.getElementById('input-protocol').click();
    });
			
    // Event handler for loading the Cochrane RoB 2.0 Guidance PDF.
    document.getElementById('input-guidance').addEventListener('change', (e) => {
        const file = e.target.files[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = (event) => {
            // Strip the Data URL prefix (`data:application/pdf;base64,`) to isolate raw Base64 data.
            guidancePdfBase64 = event.target.result.split(',')[1];
            isGuidanceLoaded = true;
            extractSignalingQuestionsFromGuidance();
        };
        reader.readAsDataURL(file);
    });
			
    // Event handler for loading the optional Study Protocol / Registry PDF.
    document.getElementById('input-protocol').addEventListener('change', (e) => {
        const file = e.target.files[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = (event) => {
            protocolPdfBase64 = event.target.result.split(',')[1];
            isProtocolLoaded = true;
            const pStatus = document.getElementById('protocol-status');
            pStatus.innerHTML = `
                <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="text-emerald-600"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><path d="m9 11 3 3L22 4"/></svg>
                <span class="text-emerald-700 font-bold">Protocol loaded.</span>
            `;
        };
        reader.readAsDataURL(file);
    });

    // Event handler for loading the Target Study PDF. Resets previous state, renders pages, and extracts metadata.
    document.getElementById('input-study').addEventListener('change', async (e) => {
        const file = e.target.files[0];
        if (!file) return;
			
        // Reset any previously loaded protocol data since a new study is being opened.
        protocolPdfBase64 = "";
        isProtocolLoaded = false;
        const inputProtocolEl = document.getElementById('input-protocol');
        if (inputProtocolEl) inputProtocolEl.value = '';
        const pStatus = document.getElementById('protocol-status');
        if (pStatus) {
            pStatus.innerHTML = `<span>ℹ️ Protocol PDF is not loaded (Optional).</span>`;
        }
			
        // Clear existing domain markers, traffic-light status circles, and assessment textareas.
        const keysToReset = typeof domainKeys !== 'undefined' ? domainKeys : [1, 2, 3, 4, 5];
        keysToReset.forEach(k => {
            document.querySelectorAll(`.marker-domain-${k}`).forEach(el => el.remove());
            if (typeof updateCircleColor === 'function') updateCircleColor(k, "");
            const ta = document.getElementById(`res-domain-${k}`);
            if (ta) ta.value = "";
        });
        document.querySelectorAll(`.marker-domain-summary`).forEach(el => el.remove());
        if (typeof updateCircleColor === 'function') updateCircleColor('summary', "");
        const sumTa = document.getElementById('res-summary');
        if (sumTa) sumTa.value = "";
        const picTa = document.getElementById('pic-textarea');
        if (picTa) picTa.value = "";

        // Update UI status badge to indicate active loading.
        const statusEl = document.getElementById('target-study-status');
        statusEl.textContent = 'Loading...';
        statusEl.className = 'text-xs px-2 py-1 bg-amber-100 text-amber-800 rounded font-bold';

        const reader = new FileReader();
        reader.onload = async (event) => {
            studyPdfBase64 = event.target.result.split(',')[1];
            isStudyLoaded = true;
            
            // Create an AbortController to cancel pending extraction API calls if an earlier step fails.
            const abortController = new AbortController();
            const signal = abortController.signal;
            
            try {
                // Execute sequential metadata extractions with 4-second delays to avoid API rate limits.
                await extractStudyInfo(signal);
                await new Promise(r => setTimeout(r, 4000));
                
                await extractOutcomesFromStudy(signal);
                await new Promise(r => setTimeout(r, 4000));
                
                await extractPICFromStudy(signal);
                
                statusEl.textContent = 'PDF Loaded & Extracted';
                statusEl.className = 'text-xs px-2 py-1 bg-emerald-100 text-emerald-800 rounded border border-emerald-300 font-bold';

            } catch (err) {
                if (err.name !== 'AbortError') abortController.abort(); 
                console.error("Batch extraction aborted due to an error:", err);
                
                statusEl.textContent = 'Extraction failed. Please check Gemini API Key and reload.';
                statusEl.className = 'text-xs px-2 py-1 bg-red-100 text-red-800 rounded border border-red-300 font-bold cursor-pointer hover:bg-red-200';
                statusEl.title = "Click here to re-select the PDF";
                statusEl.onclick = () => document.getElementById('input-study').click(); 
            }
        };
        reader.readAsDataURL(file);
        // Render visual PDF pages and index text coordinates on the canvas simultaneously.
        await renderPDFToCanvas(file);
    });
    
    // Populate default assessment prompts onto domain buttons.
    initializePrompts();
});

// ============================================================================
// AI Information Extraction Functions (Author/Year, Guidance, Outcomes, PIC)
// ============================================================================

/**
 * Uses Gemini structured JSON output to extract the first author's last name, initials, and publication year.
 */
async function extractStudyInfo(signal) {
    if (!apiKey) return;
    
    document.getElementById('study-info-bar').classList.remove('hidden');
    document.getElementById('study-author-year').textContent = "Extracting info...";
    
    // Reset traffic-light circles while loading new study info.
    for(let i=1; i<=5; i++) updateCircleColor(i, "");
    updateCircleColor('summary', "");
    
    // JSON schema enforcing strict formatting for the study citation string.
    const schema = {
        type: "OBJECT",
        properties: {
            authorYear: { type: "STRING", description: "First author's last name + space + initials (including middle initial) + space + publication year (e.g., 'Smith SK 2023')" }
        },
        required: ["authorYear"]
    };
    
    const payload = {
        contents: [{ role: "user", parts: [
            { text: "Extract the first author's last name, initials (both first and middle name initials), and publication year from the attached study PDF. Do not include periods or parentheses. Format must strictly follow: 'Lastname FI Year' (e.g., 'Smith SK 2023')." },
            { inlineData: { mimeType: "application/pdf", data: studyPdfBase64 } }
        ] }],
        generationConfig: {
            responseMimeType: "application/json",
            responseSchema: schema
        }
    };
    
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${selectedExtractionModel}:generateContent?key=${apiKey}`;
    
    try {
        const data = await fetchGeminiWithRetry(url, payload, 5, signal);
        const textResult = data.candidates?.[0]?.content?.parts?.[0]?.text;
        if (!textResult) throw new Error("Empty response");
        const result = parseSafeJSON(textResult);
        document.getElementById('study-author-year').textContent = result.authorYear || "Unknown Author Year";
    } catch (e) {
        console.error("Failed to extract study info", e);
        document.getElementById('study-author-year').textContent = "Extraction failed";
        throw e; 
    }
}

/**
 * Extracts Domain 1–5 signaling questions from the uploaded RoB 2.0 Guidance PDF
 * tailored to the selected Effect of Interest (ITT vs. Per-Protocol). Falls back to hardcoded questions on failure.
 */
async function extractSignalingQuestionsFromGuidance() {
    if (!apiKey) {
        alert("Please set your API key to extract signaling questions from the guidance.");
        return;
    }
    const statusEl = document.getElementById('guidance-status');
    statusEl.innerHTML = `
        <svg class="animate-spin -ml-1 mr-2 h-4 w-4 text-emerald-600" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path></svg>
        <span class="text-emerald-700">Extracting Signaling Questions...</span>
    `;

    // Show loading placeholder text inside domain hover tooltips.
    for (let i = 1; i <= 5; i++) {
        const tooltip = document.getElementById(`tooltip-domain-${i}`);
        if (tooltip) tooltip.innerHTML = '<span class="animate-pulse">Extracting questions via Gemini...</span>';
    }

    // Determine which causal effect is selected to filter Domain 2 signaling questions appropriately.
    const effect = document.querySelector('input[name="effect-of-interest"]:checked').value;
    const effectText = effect === 'itt' 
        ? "the effect of assignment to intervention (intention-to-treat / ITT)" 
        : "the effect of adhering to intervention (per-protocol)";

    const promptInstructions = `Extract all signaling questions for Domains 1 to 5 from the attached Cochrane RoB 2.0 guidance PDF and return them in the specified JSON format.\n**IMPORTANT:** The effect of interest for this assessment is ${effectText}. Extract ONLY the signaling questions applicable to this target effect and exclude questions specific to the other effect. Keep questions in English.`;

    // Structured schema for organizing extracted signaling questions by domain.
    const schema = {
        type: "OBJECT",
        properties: {
            domains: {
                type: "ARRAY",
                items: {
                    type: "OBJECT",
                    properties: {
                        domainNumber: { type: "INTEGER", description: "Domain number (1 to 5)" },
                        questions: {
                            type: "ARRAY",
                            items: {
                                type: "OBJECT",
                                properties: {
                                    id: { type: "STRING", description: "Question ID (e.g., '1.1', '2.1')" },
                                    text: { type: "STRING", description: "Question text" }
                                },
                                required: ["id", "text"]
                            }
                        }
                    },
                    required: ["domainNumber", "questions"]
                }
            }
        },
        required: ["domains"]
    };

    const payload = {
        contents: [{ role: "user", parts: [
            { text: promptInstructions },
            { inlineData: { mimeType: "application/pdf", data: guidancePdfBase64 } }
        ] }],
        generationConfig: {
            responseMimeType: "application/json",
            responseSchema: schema
        }
    };
    
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${selectedExtractionModel}:generateContent?key=${apiKey}`;

    try {
        const data = await fetchGeminiWithRetry(url, payload, 5);
        const textResult = data.candidates?.[0]?.content?.parts?.[0]?.text;
        const result = parseSafeJSON(textResult);
        
        // Populate `signalingQuestionsMap` with extracted questions indexed by domain and question ID.
        result.domains.forEach(d => {
            signalingQuestionsMap[d.domainNumber] = {};
            d.questions.forEach(q => {
                signalingQuestionsMap[d.domainNumber][q.id] = q.text;
            });
        });
        
        // Render extracted signaling questions into each domain's hover tooltip UI.
        for (let i = 1; i <= 5; i++) {
            const tooltip = document.getElementById(`tooltip-domain-${i}`);
            if (tooltip && signalingQuestionsMap[i]) {
                let html = `<strong class="block mb-2 text-indigo-300">Domain ${i} Signaling Questions:</strong><ul class="space-y-1.5 text-[11px] leading-tight">`;
                for (const [id, text] of Object.entries(signalingQuestionsMap[i])) {
                    html += `<li class="flex gap-2"><span class="font-bold text-emerald-400 shrink-0">${id}</span><span>${escapeHTML(text)}</span></li>`;
                }
                html += `</ul>`;
                tooltip.innerHTML = html;
            }
        }

        statusEl.innerHTML = `
            <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="text-emerald-600"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><path d="m9 11 3 3L22 4"/></svg>
            <span class="text-emerald-700 font-bold">Guidance loaded & Questions extracted for ${effect.toUpperCase()}.</span>
        `;
    } catch (e) {
        console.error("Failed to extract questions", e);
        statusEl.innerHTML = `
            <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="text-amber-600"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>
            <span>Guidance loaded (Used built-in fallback questions).</span>
        `;

        // Fallback to standard built-in Cochrane RoB 2.0 signaling questions if API extraction fails.
        const isITT = (effect === 'itt');
        signalingQuestionsMap = {
            1: { "1.1": "Was the allocation sequence random?", "1.2": "Was the allocation sequence concealed until participants were enrolled and assigned to interventions?", "1.3": "Did baseline differences between intervention groups suggest a problem with the randomization process?" },
            2: isITT 
                ? { "2.1": "Were participants aware of their assigned intervention during the trial?", "2.2": "Were carers and people delivering the interventions aware of participants' assigned intervention during the trial?", "2.3": "Were there deviations from the intended intervention that arose because of the trial context?", "2.4": "Were these deviations likely to have affected the outcome?", "2.5": "Were these deviations from intended intervention balanced between groups?", "2.6": "Was an appropriate analysis used to estimate the effect of assignment to intervention?", "2.7": "Was there potential for a substantial impact (on the result) of the failure to analyse participants in the group to which they were randomized?" }
                : { "2.1": "Were participants aware of their assigned intervention during the trial?", "2.2": "Were carers and people delivering the interventions aware of participants' assigned intervention during the trial?", "2.3": "Were important non-protocol interventions balanced across intervention groups?", "2.4": "Were there failures in implementing the intervention that could have affected the outcome?", "2.5": "Was there non-adherence to the assigned intervention regimen that could have affected participants' outcomes?", "2.6": "Was an appropriate analysis used to estimate the effect of adhering to the intervention?" },
            3: { "3.1": "Were data for this outcome available for all, or nearly all, participants randomized?", "3.2": "Is there evidence that the result was not biased by missing outcome data?", "3.3": "Could missingness in the outcome depend on its true value?", "3.4": "Is it likely that missingness in the outcome depended on its true value?" },
            4: { "4.1": "Was the method of measuring the outcome inappropriate?", "4.2": "Could measurement or ascertainment of the outcome have differed between intervention groups?", "4.3": "Were outcome assessors aware of the intervention received by study participants?", "4.4": "Could assessment of the outcome have been influenced by knowledge of intervention received?", "4.5": "Is it likely that assessment of the outcome was influenced by knowledge of intervention received?" },
            5: { "5.1": "Were the data that produced this result analysed in accordance with a pre-specified analysis plan that was finalized before unblinded outcome data were available for analysis?", "5.2": "Is the numerical result being assessed likely to have been selected, on the basis of the results, from multiple outcome measurements within the outcome domain?", "5.3": "Is the numerical result being assessed likely to have been selected, on the basis of the results, from multiple analyses of the data?" }
        };

        // Populate hover tooltips with fallback questions.
        for (let i = 1; i <= 5; i++) {
            const tooltip = document.getElementById(`tooltip-domain-${i}`);
            if (tooltip && signalingQuestionsMap[i]) {
                let html = `<strong class="block mb-2 text-amber-300">Domain ${i} Signaling Questions (Fallback):</strong><ul class="space-y-1.5 text-[11px] leading-tight">`;
                for (const [id, text] of Object.entries(signalingQuestionsMap[i])) {
                    html += `<li class="flex gap-2"><span class="font-bold text-amber-400 shrink-0">${id}</span><span>${escapeHTML(text)}</span></li>`;
                }
                html += `</ul>`;
                tooltip.innerHTML = html;
            }
        }
    }
}

// ============================================================================
// PDF Rendering & Spatial Text Indexing
// ============================================================================

/**
 * Renders every page of the target study PDF into high-resolution PNG images inside the viewer,
 * creates overlay layers for interactive domain markers, and builds a searchable character-to-coordinate map.
 */
async function renderPDFToCanvas(file) {
    const arrayBuffer = await file.arrayBuffer();
    const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
    
    const container = document.getElementById('pdf-scroll-container');
    container.innerHTML = ''; 
    globalItemList = []; 
    
    // Rendering scale factor (1.3x) for sharp text clarity in the viewer.
    const scale = 1.3; 

    for (let i = 1; i <= pdf.numPages; i++) {
        const page = await pdf.getPage(i);
        const viewport = page.getViewport({ scale: scale });
        
        // Create page wrapper container with exact viewport dimensions.
        const pageWrapper = document.createElement('div');
        pageWrapper.className = 'relative bg-white shadow-lg border border-slate-200';
        pageWrapper.style.width = `${viewport.width}px`;
        pageWrapper.style.height = `${viewport.height}px`;
        
        // Render PDF vector graphics onto an off-screen HTML5 Canvas.
        const canvas = document.createElement('canvas');
        canvas.width = viewport.width;
        canvas.height = viewport.height;
        
        const renderContext = {
            canvasContext: canvas.getContext('2d'),
            viewport: viewport
        };
        await page.render(renderContext).promise;
        
        // Convert rendered canvas to a static `<img>` element to simplify DOM/CSS layering and html2canvas export.
        const img = document.createElement('img');
        img.src = canvas.toDataURL('image/png');
        img.className = 'block';
        img.style.width = `${viewport.width}px`;
        img.style.height = `${viewport.height}px`;
        pageWrapper.appendChild(img);
        
        // Create an absolute-positioned transparent overlay layer for placing citation markers on this page.
        const markerLayer = document.createElement('div');
        markerLayer.id = `marker-layer-page-${i}`;
        markerLayer.className = 'absolute inset-0';
        pageWrapper.appendChild(markerLayer);
        
        container.appendChild(pageWrapper);
        
        // Extract text layer items and convert PDF bottom-left coordinates to browser top-left viewport coordinates.
        const textContent = await page.getTextContent();
        for (let item of textContent.items) {
            let str = item.str;
            // Normalize text by stripping non-alphanumeric characters (Unicode-aware) and converting to lowercase.
            let normalizedStr = str.replace(/[^\p{L}\p{N}]+/gu, ' ').trim().toLowerCase();
            // item.transform[4] and [5] represent the PDF x and y translation coordinates.
            let [vx, vy] = viewport.convertToViewportPoint(item.transform[4], item.transform[5]);
            
            globalItemList.push({
                rawText: str,              
                text: normalizedStr,       
                page: i,
                x: vx,
                y: vy
            });
        }
    }
    
    // Build a continuous alphanumeric character stream (`allCharsString`) and parallel lookup array (`charToItemMap`)
    // so arbitrary quote substrings spanning multiple PDF text chunks can be matched to exact screen coordinates.
    allCharsString = "";
    charToItemMap = [];
    for (let i = 0; i < globalItemList.length; i++) {
        let item = globalItemList[i];
        let str = item.text;
        if (!str) continue;
        for (let j = 0; j < str.length; j++) {
            let char = str[j].toLowerCase();
            if (/[\p{L}\p{N}]/u.test(char)) {
                allCharsString += char;
                charToItemMap.push({ item: item, globalIndex: i });
            }
        }
    }
}

// ============================================================================
// Settings Modal & Standalone HTML Export Functions
// ============================================================================

/**
 * Toggles the API key input field between masked (`password`) and visible (`text`) states.
 */
function toggleApiKeyVisibility() {
    const input = document.getElementById('api-key-input');
    const icon = document.getElementById('eye-icon');
    
    if (input.type === 'password') {
        input.type = 'text';
        icon.innerHTML = '<path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><line x1="2" y1="2" x2="22" y2="22"/>';
    } else {
        input.type = 'password';
        icon.innerHTML = '<path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"></path><circle cx="12" cy="12" r="3"></circle>';
    }
}

/**
 * Safely assigns a value to a `<select>` dropdown element, dynamically appending a new `<option>` if it does not exist.
 */
function setSelectValueSafely(selectEl, value) {
    if (!selectEl || !value) return;
    const exists = Array.from(selectEl.options).some(opt => opt.value === value);
    if (!exists) {
        const opt = document.createElement('option');
        opt.value = value;
        opt.textContent = value;
        selectEl.appendChild(opt);
    }
    selectEl.value = value;
}

/**
 * Populates current credentials/model settings into the modal fields and displays the modal.
 */
function openSettingsModal() {
    document.getElementById('api-key-input').value = apiKey || "";
    setSelectValueSafely(document.getElementById('model-select-extraction'), selectedExtractionModel || "gemini-3.5-flash");
    setSelectValueSafely(document.getElementById('model-select-assessment'), selectedAssessmentModel || "gemini-3.1-pro-preview");
    
    const btn = document.querySelector('button[onclick="applySettingsOnly()"]');
    if (btn) btn.innerText = "Set API Key & Model";
    
    document.getElementById('settings-modal').classList.remove('hidden');
}

/**
 * Hides the settings modal.
 */
function closeSettingsModal() {
    document.getElementById('settings-modal').classList.add('hidden');
}

/**
 * Updates global configuration variables, persists them to localStorage, and synchronizes UI elements.
 */
function updateInternalSettings(inputKey, inputExtModel, inputAssModel) {
    apiKey = inputKey;
    selectedExtractionModel = inputExtModel;
    selectedAssessmentModel = inputAssModel;
    
    if (inputKey) localStorage.setItem('rob2_gemini_api_key', inputKey);
    else localStorage.removeItem('rob2_gemini_api_key');
    
    localStorage.setItem('rob2_gemini_extraction_model', inputExtModel);
    localStorage.setItem('rob2_gemini_assessment_model', inputAssModel);
    
    document.getElementById('api-key-input').value = inputKey;
    document.getElementById('model-select-extraction').value = inputExtModel;
    document.getElementById('model-select-assessment').value = inputAssModel;
}

/**
 * Validates and saves the entered API key and model selections into the current session and localStorage.
 */
function applySettingsOnly() {
    const inputKey = document.getElementById('api-key-input').value.trim();
    const inputExtModel = document.getElementById('model-select-extraction').value;
    const inputAssModel = document.getElementById('model-select-assessment').value;
    
    if (!inputKey) {
        alert("Please enter your Gemini API Key.");
        return;
    }
    updateInternalSettings(inputKey, inputExtModel, inputAssModel);
    
    const btn = document.querySelector('button[onclick="applySettingsOnly()"]');
    if (btn) btn.innerText = "Applied!";
}

/**
 * Serializes the entire web application's current DOM state (optionally embedding the API key and model selections)
 * and downloads it as a self-contained `.htm` file for offline/portable reuse.
 */
function saveAndDownloadApp(removeKey = false) {
    const inputKey = document.getElementById('api-key-input').value.trim();
    const inputExtModel = document.getElementById('model-select-extraction').value;
    const inputAssModel = document.getElementById('model-select-assessment').value;
    
    const keyInputEl = document.getElementById('api-key-input');
    const extSelectEl = document.getElementById('model-select-extraction');
    const assSelectEl = document.getElementById('model-select-assessment');

    // Either strip the API key or bake it into the HTML input's `value` attribute.
    if (removeKey) {
        updateInternalSettings("", inputExtModel, inputAssModel);
        keyInputEl.setAttribute('value', ""); 
    } else {
        if (!inputKey) {
            alert("Please enter your Gemini API Key.");
            return;
        }
        updateInternalSettings(inputKey, inputExtModel, inputAssModel);
        keyInputEl.setAttribute('value', inputKey); 
    }

    // Persist selected `<option>` states as explicit HTML `selected` attributes so they survive DOM serialization.
    Array.from(extSelectEl.options).forEach(opt => {
        if (opt.value === inputExtModel) opt.setAttribute('selected', 'selected');
        else opt.removeAttribute('selected');
    });
    Array.from(assSelectEl.options).forEach(opt => {
        if (opt.value === inputAssModel) opt.setAttribute('selected', 'selected');
        else opt.removeAttribute('selected');
    });

    // Clear file input paths and sync live textarea values into their inner text content before cloning HTML.
    document.getElementById('input-guidance').value = "";
    document.getElementById('input-study').value = "";
    
    const textareas = document.querySelectorAll('textarea');
    textareas.forEach(ta => { ta.textContent = ta.value; });

    closeSettingsModal();
    
    // Serialize the entire document HTML into a downloadable Blob.
    const htmlContent = "<!DOCTYPE html>\n" + document.documentElement.outerHTML;
    const blob = new Blob([htmlContent], { type: "text/html;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    
    const a = document.createElement('a');
    a.href = url;
    a.download = "rob2-assessor-eng.htm";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
}

/**
 * Queries the Gemini `/models` endpoint using the provided API key and populates both model dropdowns
 * with all available models supporting `generateContent`.
 */
async function fetchAvailableModels() {
    const keyInput = document.getElementById('api-key-input').value.trim();
    if (!keyInput) {
        alert("Please enter your Gemini API Key first.");
        return;
    }
    
    const selectExt = document.getElementById('model-select-extraction');
    const selectAss = document.getElementById('model-select-assessment');
    const origExt = selectExt.innerHTML;
    const origAss = selectAss.innerHTML;
    
    selectExt.innerHTML = '<option>Fetching models...</option>';
    selectAss.innerHTML = '<option>Fetching models...</option>';
    
    try {
        const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${keyInput}`);
        if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
        const data = await response.json();
        
        selectExt.innerHTML = ''; 
        selectAss.innerHTML = '';
        let hasValidModels = false;
        
        // Filter models that support content generation and strip the `models/` prefix.
        data.models.forEach(m => {
            if (m.supportedGenerationMethods && m.supportedGenerationMethods.includes('generateContent')) {
                hasValidModels = true;
                const modelName = m.name.replace('models/', '');
                
                const opt1 = document.createElement('option');
                opt1.value = modelName;
                opt1.textContent = modelName;
                if (modelName === selectedExtractionModel) opt1.selected = true;
                selectExt.appendChild(opt1);
                
                const opt2 = document.createElement('option');
                opt2.value = modelName;
                opt2.textContent = modelName;
                if (modelName === selectedAssessmentModel) opt2.selected = true;
                selectAss.appendChild(opt2);
            }
        });
        
        if (!hasValidModels) {
            selectExt.innerHTML = origExt;
            selectAss.innerHTML = origAss;
            alert("No usable models found for this API key.");
        }
    } catch (error) {
        console.error("Error fetching models:", error);
        selectExt.innerHTML = origExt;
        selectAss.innerHTML = origAss;
        alert("Failed to fetch models. Please check your API key and try again.");
    }
}

// ============================================================================
// Prompt Management & Customization Modal Handlers
// ============================================================================

/**
 * Sets the default Cochrane RoB 2.0 prompt instructions on each domain button and the summary button
 * unless the user has already customized them (`data-customized="true"`).
 */
function initializePrompts() {
    const effect = document.querySelector('input[name="effect-of-interest"]:checked').value;
    const effectName = effect === 'itt' 
        ? "the effect of assignment to intervention (intention-to-treat / ITT)" 
        : "the effect of adhering to intervention (per-protocol)";

    const domains = [
        { num: 1, name: "Domain 1: Randomisation process" },
        { num: 2, name: "Domain 2: Deviations from intended interventions" },
        { num: 3, name: "Domain 3: Missing outcome data" },
        { num: 4, name: "Domain 4: Measurement of the outcome" },
        { num: 5, name: "Domain 5: Selection of the reported result" }
    ];

    for (let i = 1; i <= 5; i++) {
        const btn = document.getElementById(`btn-domain-${i}`);
        if (btn && btn.getAttribute('data-customized') !== 'true') {
            const dInfo = domains[i-1];
            const defaultPrompt = `Assess ${dInfo.name} for the attached study PDF using Cochrane RoB 2.0 methodology.\nEvaluate ONLY the signaling questions extracted from the guidance that correspond to this domain. Do not answer questions from other domains.\nFor each signaling question, provide a verbatim quote (10-30 words) from the study text justifying your answer in the 'quote' field. The quote must match the text exactly to enable document highlighting.\nIf the supporting evidence comes from a figure or table, extract the relevant text and record the identifier (e.g., 'Figure 1', 'Table 2') in 'sourceElement'; otherwise leave it empty.\nProvide detailed step-by-step reasoning for each question and for the overall domain judgement in English.\n\nOptionally evaluate the predicted direction of bias on the estimated effect. Select exactly one of:\n- Favours experimental\n- Favours comparator\n- Towards null\n- Away from null\n- Unpredictable\n[IMPORTANT] Predicting direction of bias is often challenging. Select a specific direction ONLY when explicitly supported by the trial text or grounded in strong epidemiological/statistical logic. If there is uncertainty, select 'Unpredictable'. State your rationale in 'direction_reasoning'.\nReturn the response strictly in the specified JSON format.`;
            btn.setAttribute('data-prompt', defaultPrompt);
            btn.setAttribute('title', "【Prompt】\n" + defaultPrompt + "\n\n(Shift+Click to edit)");
        }
    }

    const summaryBtn = document.getElementById('btn-domain-summary');
    if (summaryBtn && summaryBtn.getAttribute('data-customized') !== 'true') {
        const defaultSummaryPrompt = `Determine the Overall Risk of Bias for the attached study PDF under Cochrane RoB 2.0.\nThe evaluation must assess ${effectName}.\nSynthesize the assessments from Domains 1 to 5 strictly adhering to Cochrane RoB 2.0 algorithmic logic:\n- Low risk: Low risk for all domains.\n- Some concerns: Some concerns in at least one domain, but no High risk in any domain.\n- High risk: High risk in at least one domain, or Some concerns for multiple domains in a way that substantially lowers confidence.\n\nEvaluate the overall predicted direction of bias (Favours experimental / Favours comparator / Towards null / Away from null / Unpredictable) with clear justification in 'direction_reasoning'. Output all reasoning in English in the specified JSON format.`;
        summaryBtn.setAttribute('data-prompt', defaultSummaryPrompt);
        summaryBtn.setAttribute('title', "【Prompt】\n" + defaultSummaryPrompt + "\n\n(Shift+Click to edit)");
    }
}

/**
 * Handles clicks on domain/summary assessment buttons with modifier-key support:
 * - Ctrl+Click: Opens a read-only preview modal showing the full assembled system + context + task prompt.
 * - Shift+Click: Opens an editable modal allowing the user to customize the base prompt for that domain.
 * - Normal Click: Executes the Gemini RoB assessment directly.
 */
function handleAssessClick(event, domainNum, isSummary) {
    const btnId = isSummary ? 'btn-domain-summary' : `btn-domain-${domainNum}`;
    const btn = document.getElementById(btnId);

    const modal = document.getElementById('prompt-edit-modal');
    const textarea = document.getElementById('prompt-edit-textarea');
    const titleEl = document.getElementById('prompt-edit-title');

    const saveBtn = modal.querySelector('button[onclick="savePromptEdit()"]');
    const cancelBtns = modal.querySelectorAll('button[onclick="closePromptEditModal()"]');
    
    let textCancelBtn = null;
    cancelBtns.forEach(b => {
        const text = b.innerText.trim();
        if (text === 'Cancel' || text === 'OK') {
            textCancelBtn = b;
        }
    });

    if (event.ctrlKey) {
        // Read-only full prompt preview mode.
        editingButtonId = null; 
        titleEl.innerText = isSummary ? "Full Prompt Preview (Summary)" : `Full Prompt Preview (Domain ${domainNum})`;
        
        let systemPrompt = "You are an expert peer reviewer for clinical trials. Carefully understand the first attachment (Cochrane RoB 2.0 Guidance PDF). Apply its evaluation logic and domain-specific signaling questions to evaluate the second attachment (Target Study PDF). Conduct all reasoning and outputs strictly in English.\n\n";
        if (typeof isProtocolLoaded !== 'undefined' && isProtocolLoaded) {
            systemPrompt = "You are an expert peer reviewer for clinical trials. Carefully understand the first attachment (Cochrane RoB 2.0 Guidance PDF). Apply its evaluation logic and domain-specific signaling questions to evaluate the second attachment (Target Study PDF). Furthermore, utilize the third attachment (Study Protocol / Registry PDF) to rigorously verify pre-specified analysis plans and reporting bias. Conduct all reasoning and outputs strictly in English.\n\n";
        }

        const dynamicPrefix = typeof getDynamicContextPrefix === 'function' ? getDynamicContextPrefix() : "";
        const basePrompt = btn.getAttribute('data-prompt') || "";
        
        let fullPrompt = systemPrompt + dynamicPrefix + basePrompt;
        if (isSummary) {
            fullPrompt += "\n\n(Note: During execution, previous domain assessments will be appended here automatically.)";
        }
        
        textarea.value = fullPrompt;
        textarea.readOnly = true;
        textarea.classList.add('bg-slate-50', 'text-slate-600', 'focus:ring-0');

        if (saveBtn) saveBtn.style.display = 'none';
        if (textCancelBtn) {
            textCancelBtn.innerText = "OK";
            textCancelBtn.className = "bg-blue-600 hover:bg-blue-700 text-white px-6 py-2 rounded shadow-sm transition-colors text-sm font-medium";
        }
        
        modal.classList.remove('hidden');

    } else if (event.shiftKey) {
        // Interactive prompt editing mode.
        editingButtonId = btnId;
        titleEl.innerText = isSummary ? "Edit Prompt (Summary)" : `Edit Prompt (Domain ${domainNum})`;
        
        textarea.value = btn.getAttribute('data-prompt');
        textarea.readOnly = false;
        textarea.classList.remove('bg-slate-50', 'text-slate-600', 'focus:ring-0');

        if (saveBtn) saveBtn.style.display = 'inline-block';
        if (textCancelBtn) {
            textCancelBtn.innerText = "Cancel";
            textCancelBtn.className = "bg-slate-200 hover:bg-slate-300 text-slate-800 px-4 py-2 rounded shadow-sm transition-colors text-sm font-medium";
        }
        
        modal.classList.remove('hidden');
        
    } else {
        // Standard execution mode.
        if (isSummary) {
            assessWithGemini(null, true);
        } else {
            assessWithGemini(domainNum, false);
        }
    }
}

/**
 * Closes the prompt editor/preview modal and resets the active editing target ID.
 */
function closePromptEditModal() {
    document.getElementById('prompt-edit-modal').classList.add('hidden');
    editingButtonId = null;
}

/**
 * Saves the modified prompt text back to the target button's `data-prompt` attribute
 * and marks it as customized so `initializePrompts()` will not overwrite it.
 */
function savePromptEdit() {
    if (!editingButtonId) return;
    const newPrompt = document.getElementById('prompt-edit-textarea').value;
    const btn = document.getElementById(editingButtonId);
    if (btn) {
        btn.setAttribute('data-prompt', newPrompt); 
        btn.setAttribute('title', "【Prompt】\n" + newPrompt + "\n\n(Shift+Click to edit)"); 
        btn.setAttribute('data-customized', 'true');
    }
    closePromptEditModal();
}

// ============================================================================
// Structured JSON Schemas & Traffic-Light UI Helpers
// ============================================================================

// Gemini response schema for individual RoB 2.0 domain evaluations (Domains 1–5).
const domainSchema = {
    type: "OBJECT",
    properties: {
        reasoning: { type: "STRING", description: "Comprehensive reasoning and justification for the domain evaluation in English." },
        direction_of_bias: { type: "STRING", description: "Favours experimental / Favours comparator / Towards null / Away from null / Unpredictable" },
        direction_reasoning: { type: "STRING", description: "Logical explanation for the selected direction of bias or rationale for Unpredictable in English." },
        evaluations: {
            type: "ARRAY",
            items: {
                type: "OBJECT",
                properties: {
                    question: { type: "STRING", description: "Signaling question ID and question text (e.g., '1.1 Was the allocation sequence random?')" },
                    answer: { type: "STRING", description: "Yes / Probably yes / Probably no / No / No information / Not applicable" },
                    quote: { type: "STRING", description: "Direct verbatim quote from the trial text supporting the answer." },
                    sourceElement: { type: "STRING", description: "Identifier if cited from figures or tables (e.g., 'Figure 1', 'Table 2'), otherwise empty string." }
                },
                required: ["question", "answer", "quote", "sourceElement"]
            }
        },
        judgement: { type: "STRING", description: "Low risk / Some concerns / High risk" }
    },
    required: ["reasoning", "direction_of_bias", "direction_reasoning", "evaluations", "judgement"]
};

// Gemini response schema for the Overall Risk of Bias summary evaluation.
const summarySchema = {
    type: "OBJECT",
    properties: {
        reasoning: { type: "STRING", description: "Comprehensive synthesis and overall reasoning across all domains in English." },
        direction_of_bias: { type: "STRING", description: "Favours experimental / Favours comparator / Towards null / Away from null / Unpredictable" },
        direction_reasoning: { type: "STRING", description: "Overall justification for direction of bias in English." },
        overallJudgement: { type: "STRING", description: "Overall Risk of Bias (Low risk / Some concerns / High risk)" }
    },
    required: ["reasoning", "direction_of_bias", "direction_reasoning", "overallJudgement"]
};

/**
 * Toggles the loading spinner/pulse state and disabled status of an assessment button.
 */
function setButtonState(domain, isLoading) {
    const btn = document.getElementById(domain === 'summary' ? 'btn-domain-summary' : `btn-domain-${domain}`);
    if (btn) {
        btn.disabled = isLoading;
        btn.textContent = isLoading ? "Assessing..." : (domain === 'summary' ? "Assess Summary" : `Assess`);
        if(isLoading) {
            btn.classList.add('animate-pulse');
        } else {
            btn.classList.remove('animate-pulse');
        }
    }
}

/**
 * Updates the visual traffic-light indicator circle (Green/Yellow/Red) and records the corresponding
 * numeric score (`0`, `-1`, `-2`, or `null`) in `domainScores`.
 */
function updateCircleColor(domain, judgement) {
    let circleId = domain === 'summary' ? 'circle-summary' : `circle-d${domain}`;
    let circle = document.getElementById(circleId);
    if (!circle) return;

    circle.className = `w-3.5 h-3.5 rounded-full border-2`;
    
    if (!judgement) {
        circle.classList.add('bg-transparent', 'border-slate-300');
        domainScores[domain] = null;
        return;
    }

    const j = judgement.toLowerCase();
    if (j.includes("low")) {
        circle.classList.add('bg-emerald-500', 'border-emerald-600');
        domainScores[domain] = 0;
    } else if (j.includes("some")) {
        circle.classList.add('bg-yellow-400', 'border-yellow-500');
        domainScores[domain] = -1;
    } else if (j.includes("high")) {
        circle.classList.add('bg-red-500', 'border-red-600');
        domainScores[domain] = -2;
    } else {
        circle.classList.add('bg-transparent', 'border-slate-300');
        domainScores[domain] = null;
    }
}

/**
 * Formats the 5 domain scores and overall summary score as a tab-separated values (TSV) string
 * and copies it to the system clipboard for direct pasting into Excel or RevMan.
 */
function copyScoresToClipboard() {
    let scores = [
        domainScores[1] !== null ? domainScores[1] : "",
        domainScores[2] !== null ? domainScores[2] : "",
        domainScores[3] !== null ? domainScores[3] : "",
        domainScores[4] !== null ? domainScores[4] : "",
        domainScores[5] !== null ? domainScores[5] : "",
        domainScores['summary'] !== null ? domainScores['summary'] : ""
    ];
    let tsv = scores.join("\t");
    navigator.clipboard.writeText(tsv).then(() => {
        const btn = document.getElementById('btn-copy-scores');
        const originalHTML = btn.innerHTML;
        btn.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg> Copied!`;
        btn.classList.add('bg-emerald-100', 'text-emerald-700', 'border-emerald-200');
        btn.classList.remove('bg-blue-50', 'text-blue-700', 'border-blue-200');
        
        // Revert button appearance after 2 seconds.
        setTimeout(() => { 
            btn.innerHTML = originalHTML; 
            btn.classList.remove('bg-emerald-100', 'text-emerald-700', 'border-emerald-200');
            btn.classList.add('bg-blue-50', 'text-blue-700', 'border-blue-200');
        }, 2000);
    });
}

/**
 * Maps numeric domain scores (`0`, `-1`, `-2`) to CSS badge classes for Word report export.
 */
function getScoreClass(val) {
    if(val === 0) return 'low';
    if(val === -1) return 'some';
    if(val === -2) return 'high';
    return 'na';
}

/**
 * Maps numeric domain scores (`0`, `-1`, `-2`) to human-readable Risk of Bias labels.
 */
function getScoreText(val) {
    if(val === 0) return "Low Risk of Bias";
    if(val === -1) return "Some Concerns";
    if(val === -2) return "High Risk of Bias";
    return "Not Assessed";
}

// ============================================================================
// Report Export Functions (Word .doc & Marked-Up PDF PNG ZIP)
// ============================================================================

/**
 * Generates an MS Word-compatible HTML report containing study metadata, traffic-light summary table,
 * PIC details, and full reasoning across all domains. Can either download directly or return a Blob.
 */
function exportReport(returnBlob = false) {
    const authorYear = document.getElementById('study-author-year').textContent.trim();
    // Sanitize study identifier for safe filename usage.
    const safeName = authorYear.replace(/[^a-zA-Z0-9]/g, '_') || 'Study';

    const selectedOutcomeRadio = document.querySelector('input[name="target-outcome"]:checked');
    const outcomeName = selectedOutcomeRadio ? selectedOutcomeRadio.value : "Not selected";

    const effectOfInterest = document.querySelector('input[name="effect-of-interest"]:checked').value === 'itt' 
        ? "Intention-to-treat (ITT)" 
        : "Per-protocol";

    // Extract elapsed processing time recorded at the bottom of the summary textarea, if present.
    const summaryText = document.getElementById('res-summary').value || '';
    const timeMatch = summaryText.match(/Time lapsed:\s*([^\n]+)/);
    const timeLapsedStr = timeMatch ? timeMatch[1].trim() : 'N/A (Individual assessment or not completed)';

    // Retrieve active AI model names for audit trail documentation in the report footer.
    const extModel = typeof selectedExtractionModel !== 'undefined' ? selectedExtractionModel : 'Unknown';
    const assModel = typeof selectedAssessmentModel !== 'undefined' ? selectedAssessmentModel : 'Unknown';

    // Helper generating colored Unicode circle symbols for Word document rendering.
    const getCircleHtml = (val) => {
        let color = "#cbd5e1"; 
        if (val === 0) color = "#10b981"; 
        if (val === -1) color = "#facc15"; 
        if (val === -2) color = "#ef4444"; 
        return `<font color="${color}" style="font-size: 24pt;">●</font>`;
    };

    let content = `
    <html xmlns:o='urn:schemas-microsoft-com:office:office' xmlns:w='urn:schemas-microsoft-com:office:word' xmlns='http://www.w3.org/TR/REC-html40'>
    <head>
        <meta charset="utf-8">
        <title>RoB 2.0 Assessment - ${escapeHTML(authorYear)}</title>
        <style>
            body { font-family: Arial, sans-serif; line-height: 1.5; color: #333; }
            h1 { color: #1e3a8a; border-bottom: 2px solid #1e3a8a; padding-bottom: 5px; font-size: 18pt; }
            h2 { color: #2563eb; margin-top: 25px; margin-bottom: 10px; font-size: 14pt; }
            .score { font-weight: bold; padding: 5px; border-radius: 4px; display: inline-block; margin-bottom: 10px; border: 1px solid #ccc; font-size: 10pt; }
            .low { background-color: #d1fae5; color: #047857; }
            .some { background-color: #fef08a; color: #a16207; }
            .high { background-color: #fee2e2; color: #b91c1c; }
            .na { background-color: #f1f5f9; color: #64748b; }
            .meta-info { background-color: #f8fafc; padding: 10px; border-left: 4px solid #3b82f6; margin-bottom: 20px; font-size: 10pt; }
            .footer-info { background-color: #f8fafc; padding: 10px; border-top: 2px solid #cbd5e1; margin-top: 30px; font-size: 9.5pt; color: #475569; }
            .traffic-light-table { border: none; border-collapse: collapse; margin: 15px 0; }
            .traffic-light-table td { border: none; padding: 0 5px; text-align: center; vertical-align: middle; }
            .label-cell { font-size: 8pt; color: #64748b; font-weight: bold; }
            pre { white-space: pre-wrap; font-family: "Courier New", Courier, monospace; background: #f8fafc; padding: 10px; border: 1px solid #cbd5e1; font-size: 9pt; }
        </style>
    </head>
    <body>
        <h1>Cochrane RoB 2.0 Assessment Report</h1>
        
        <div class="meta-info">
            <p><strong>Target Study:</strong> ${escapeHTML(authorYear)}</p>
            <p><strong>Target Outcome:</strong> ${escapeHTML(outcomeName)}</p>
            <p><strong>Effect of Interest:</strong> ${escapeHTML(effectOfInterest)}</p>
        </div>

        <table width="100%" style="border: none; margin: 0; padding: 0;">
            <tr>
                <td valign="top" width="55%" style="border: none; padding: 0; margin: 0;">
                    <h2 style="margin-top: 0;">Risk of Bias Summary</h2>
                    <table class="traffic-light-table">
                        <tr>
                            <td class="label-cell">D1</td>
                            <td class="label-cell">D2</td>
                            <td class="label-cell">D3</td>
                            <td class="label-cell">D4</td>
                            <td class="label-cell">D5</td>
                            <td style="width: 30px;"></td> <td class="label-cell">Overall</td>
                        </tr>
                        <tr>
                            <td>${getCircleHtml(domainScores[1])}</td>
                            <td>${getCircleHtml(domainScores[2])}</td>
                            <td>${getCircleHtml(domainScores[3])}</td>
                            <td>${getCircleHtml(domainScores[4])}</td>
                            <td>${getCircleHtml(domainScores[5])}</td>
                            <td></td> <td>${getCircleHtml(domainScores['summary'])}</td>
                        </tr>
                    </table>
                </td>
                <td valign="top" width="45%" style="border: none; padding: 0 0 0 20px; margin: 0; border-left: 1px solid #cbd5e1;">
                    <h2 style="margin-top: 0;">PIC Information</h2>
                    <pre style="white-space: pre-wrap; font-family: Arial, sans-serif; background: none; border: none; padding: 0; font-size: 10pt; color: #333;">${escapeHTML(document.getElementById('pic-textarea').value || '')}</pre>
                </td>
            </tr>
        </table>
        
        <hr style="border: 0; border-top: 1px solid #eee; margin: 20px 0;">

        <h2>Overall Summary Details</h2>
        <div class="score ${getScoreClass(domainScores['summary'])}">${getScoreText(domainScores['summary'])}</div>
        <pre>${escapeHTML(summaryText || 'Not assessed.')}</pre>
    `;

    // Append detailed assessment blocks for each of the 5 domains.
    for(let i=1; i<=5; i++) {
        content += `
        <h2>Domain ${i} Details</h2>
        <div class="score ${getScoreClass(domainScores[i])}">${getScoreText(domainScores[i])}</div>
        <pre>${escapeHTML(document.getElementById(`res-domain-${i}`).value || 'Not assessed.')}</pre>
        `;
    }

    // Append execution metadata footer.
    content += `
        <div class="footer-info">
            <p style="margin: 2px 0;"><strong>Time lapsed:</strong> ${escapeHTML(timeLapsedStr)}</p>
            <p style="margin: 2px 0;"><strong>AI Model (Guidance &amp; Target Extraction):</strong> ${escapeHTML(extModel)}</p>
            <p style="margin: 2px 0;"><strong>AI Model (RoB Assessment):</strong> ${escapeHTML(assModel)}</p>
        </div>
    </body></html>`;

    // Prepend UTF-8 BOM (`\ufeff`) so MS Word opens the HTML file with proper character encoding.
    let blob = new Blob(['\ufeff', content], { type: 'application/msword' });
    let filename = `RoB2_Report_${safeName}.doc`;
	
    if (returnBlob) {
        return { blob: blob, filename: filename };
    }

    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
}

/**
 * Captures each rendered PDF page together with its overlaid RoB domain markers using `html2canvas`,
 * packages them as PNG files inside a ZIP archive via `JSZip`, and triggers a download.
 */
async function exportPDFAsPNG(returnBlob = false) {
    if (!isStudyLoaded) {
        alert("Please load the Target Study PDF first.");
        return;
    }
    
    if (typeof JSZip === 'undefined') {
        alert("JSZip library is not loaded. Please ensure you have internet connection to fetch the CDN.");
        return;
    }
    
    const btn = document.getElementById('btn-export-png');
    const originalText = btn.innerHTML;
    btn.innerHTML = `<svg class="animate-spin h-3.5 w-3.5 mr-1" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path></svg> Zipping...`;
    btn.disabled = true;

    try {
        const pages = document.querySelectorAll('#pdf-scroll-container > .relative');
        const authorYear = document.getElementById('study-author-year').textContent.trim();
        const safeName = authorYear.replace(/[^a-zA-Z0-9]/g, '_') || 'Study';
        
        const zip = new JSZip();
        const folder = zip.folder(`${safeName}_MarkedUp_PDFs`);
        
        // Iterate through each page wrapper and rasterize it into a PNG image.
        for (let i = 0; i < pages.length; i++) {
            const page = pages[i];
            
            const canvas = await html2canvas(page, { 
                scale: 1.5,
                useCORS: true,
                logging: false
            });
            
            const dataUrl = canvas.toDataURL("image/png");
            const base64Data = dataUrl.split(',')[1];
            
            folder.file(`Page_${i + 1}.png`, base64Data, {base64: true});
            
            // Brief yield to prevent UI thread freezing on large multi-page PDFs.
            await new Promise(r => setTimeout(r, 100)); 
        }
        
        const zipContent = await zip.generateAsync({type:"blob"});
		
		if (returnBlob) {
            btn.innerHTML = originalText;
            btn.disabled = false;
            return { blob: zipContent, filename: `${safeName}_RoB2_MarkedUp.zip` };
        }
		
        const url = URL.createObjectURL(zipContent);
        const a = document.createElement('a');
        a.href = url;
        a.download = `${safeName}_RoB2_MarkedUp.zip`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
        
    } catch(e) {
        console.error("Failed to export ZIP", e);
        alert("Failed to export ZIP file.");
    } finally {
        btn.innerHTML = originalText;
        btn.disabled = false;
    }
}

// ============================================================================
// Core Gemini RoB 2.0 Assessment Execution
// ============================================================================

/**
 * Sends the Guidance PDF, Target Study PDF, (optional) Protocol PDF, and assembled prompt instructions
 * to the selected Gemini assessment model, parses the structured response, updates the UI, and places PDF markers.
 */
async function assessWithGemini(domainNum, isSummary) {
    if (!apiKey) {
        alert("Gemini API Key is not set. Please click the 'Settings' button on the top right to set your API Key.");
        return;
    }
    if (!isGuidanceLoaded) {
        alert("Please load the Cochrane RoB 2.0 Guidance PDF first.");
        return;
    }
    if (!isStudyLoaded) {
        alert("Please open the Target Study PDF first.");
        return;
    }

    const targetId = isSummary ? 'summary' : domainNum;
    const textArea = document.getElementById(`res-${isSummary ? 'summary' : 'domain-' + domainNum}`);
    
    // Reset UI state for the target domain before starting analysis.
    textArea.value = "AI is analyzing... (Please wait)";
    updateCircleColor(targetId, ""); 
    if (!isSummary) {
        document.querySelectorAll(`.marker-domain-${domainNum}`).forEach(el => el.remove());
    }
    
    setButtonState(targetId, true);

    // Retrieve base prompt from the button's data attribute.
    let taskPrompt = "";
    const btnId = isSummary ? 'btn-domain-summary' : `btn-domain-${domainNum}`;
    const btn = document.getElementById(btnId);
    if (btn && btn.hasAttribute('data-prompt')) {
        taskPrompt = btn.getAttribute('data-prompt');
    } else {
        alert("Prompt is missing. Please reload the page.");
        setButtonState(targetId, false);
        return;
    }

    // Prepend dynamic evaluation context (PIC, Target Outcome, Effect of Interest, Protocol presence).
	taskPrompt = getDynamicContextPrefix() + taskPrompt;

    // For Overall Summary assessment, append the completed outputs of Domains 1–5 to enforce algorithmic consistency.
    if (isSummary) {
        let previousResultsContext = "\n\n[Previous Domain Evaluation Results (Reference)]\n";
        for (let d = 1; d <= 5; d++) {
            const ta = document.getElementById(`res-domain-${d}`);
            if (ta && ta.value && !ta.value.includes("AI is analyzing.") && ta.value.trim() !== "") {
                previousResultsContext += `--- Domain ${d} ---\n${ta.value}\n\n`;
            } else {
                previousResultsContext += `--- Domain ${d} ---\nNot assessed or no result available\n\n`;
            }
        }
        taskPrompt += previousResultsContext;
        taskPrompt += "You MUST adhere strictly to the results in [Previous Domain Evaluation Results] above. Your Overall Risk of Bias judgement must be strictly consistent with the Cochrane RoB 2.0 algorithmic rule based on the domain ratings.";
    }

    // Assemble multimodal content parts (2 or 3 inline PDFs + prompt text).
    let parts = [];
    if (isProtocolLoaded) {
        parts = [
            { text: "You are an expert peer reviewer for clinical trials. Carefully understand the first attachment (Cochrane RoB 2.0 Guidance PDF) and apply its methodology. The second attachment is the Target Study PDF, and the third is the Study Protocol PDF.\n\n[Attachment 1: Guidance PDF]" },
            { inlineData: { mimeType: "application/pdf", data: guidancePdfBase64 } },
            { text: "[Attachment 2: Target Study PDF]" },
            { inlineData: { mimeType: "application/pdf", data: studyPdfBase64 } },
            { text: "[Attachment 3: Study Protocol PDF]" },
            { inlineData: { mimeType: "application/pdf", data: protocolPdfBase64 } },
            { text: "[Evaluation Instructions]\n" + taskPrompt } 
        ];
    } else {
        parts = [
            { text: "You are an expert peer reviewer for clinical trials. Carefully understand the first attachment (Cochrane RoB 2.0 Guidance PDF) and apply its methodology. The second attachment is the Target Study PDF.\n\n[Attachment 1: Guidance PDF]" },
            { inlineData: { mimeType: "application/pdf", data: guidancePdfBase64 } },
            { text: "[Attachment 2: Target Study PDF]" },
            { inlineData: { mimeType: "application/pdf", data: studyPdfBase64 } },
            { text: "[Evaluation Instructions]\n" + taskPrompt } 
        ];
    }

    // Use low temperature (0.1) for deterministic, reproducible clinical trial evaluations.
    const payload = {
        contents: [{ role: "user", parts: parts }],
        generationConfig: {
            temperature: 0.1, 
            responseMimeType: "application/json",
            responseSchema: isSummary ? summarySchema : domainSchema
        }
    };

    const url = `https://generativelanguage.googleapis.com/v1beta/models/${selectedAssessmentModel}:generateContent?key=${apiKey}`;
    const delays = [1000, 2000, 4000, 8000, 16000];
    
    // Retry loop (up to 6 attempts) with exponential backoff.
    for (let i = 0; i < 6; i++) {
        try {
            const response = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });
            
            if (!response.ok) {
                const errBody = await response.text();
                throw new Error(`HTTP error! status: ${response.status} - ${errBody}`);
            }
            
            const data = await response.json();
            const textResult = data.candidates?.[0]?.content?.parts?.[0]?.text;
            if (!textResult) throw new Error("Empty response from API");
            
            const result = parseSafeJSON(textResult);

            if (isSummary) {
                // Format and display Overall Summary assessment results.
                let output = `[Overall Judgement]\n${result.overallJudgement}\n\n`;
                output += `[Direction of Bias]\n${result.direction_of_bias}\n\n`;
                output += `[Support for Direction]\n${result.direction_reasoning}\n\n`;
                output += `[Reasoning]\n${result.reasoning}\n`;
                textArea.value = output;
                updateCircleColor('summary', result.overallJudgement);
            } else {
                // Format and display individual domain assessment results and signaling question quotes.
                let output = `[Judgement]\n${result.judgement}\n\n`;
                output += `[Direction of Bias]\n${result.direction_of_bias}\n\n`;
                output += `[Support for Direction]\n${result.direction_reasoning}\n\n`;
                output += `[Reasoning]\n${result.reasoning}\n\n`;
                output += `[Signaling Questions]\n`;
                
                updateCircleColor(domainNum, result.judgement);
                
                const newQuotes = [];
                result.evaluations.forEach(ev => {
                    output += `-----------------------------------\n`;
                    output += `Question ${ev.question} : ${ev.answer}\n`;
                    output += `Quote: "${ev.quote}"\n`;
                    if (ev.sourceElement) {
                        output += `(Source: ${ev.sourceElement})\n`;
                    }

                    newQuotes.push({
                        domain: domainNum,
                        question: ev.question,
                        answer: ev.answer,
                        quote: ev.quote || "",
                        sourceElement: ev.sourceElement || ""
                    });
                });
                textArea.value = output;

                // Place interactive citation badges onto the rendered PDF pages if text mapping is available.
                if (newQuotes.length > 0 && charToItemMap.length > 0) {
                    placeMarkersOnPDF(newQuotes);
                }
            }
            break;
            
        } catch (error) {
            console.error("Attempt", i+1, "failed:", error);
            if (i === 5) {
                textArea.value = `API error occurred: ${error.message}\nPlease check your API key, quotas, or try again later.`;
            } else {
                await new Promise(r => setTimeout(r, delays[i]));
            }
        }
    }
    setButtonState(targetId, false);
}

// ============================================================================
// PDF Citation Marker Placement & Collision Avoidance
// ============================================================================

/**
 * Searches the indexed study text for each signaling question's supporting quote or figure/table identifier,
 * resolves collisions with existing markers, and renders clickable badge buttons onto the PDF pages.
 */
function placeMarkersOnPDF(quotes) {
    if (quotes.length === 0) return;

    const domainNum = quotes[0].domain;
    // Remove any existing markers belonging to this domain before placing updated ones.
    document.querySelectorAll(`.marker-domain-${domainNum}`).forEach(el => el.remove());

    let lastFoundPage = 1;

    quotes.forEach((q, index) => {
        let matchIndex = -1;
        let isNoQuote = false;

        // Detect empty or placeholder "no information / N/A" quotes that cannot be matched in the text.
        if (!q.quote || q.quote.trim() === "" || /^(n\/?a|none|not\s*applicable|no\s*information|なし|該当なし)$/i.test(q.quote.trim())) {
            isNoQuote = true;
        }

        /**
         * Helper that normalizes a quote string and searches `allCharsString` using multi-window matching
         * (first 40 chars -> first 20 chars -> middle 20 chars -> last 20 chars) for resilience against OCR/hyphenation discrepancies.
         */
        function performTextSearch(quoteText) {
            if (!quoteText) return -1;
            let quoteChars = "";
            for (let j = 0; j < quoteText.length; j++) {
                let char = quoteText[j].toLowerCase();
                if (/[\p{L}\p{N}]/u.test(char)) quoteChars += char;
            }
            
            if (quoteChars.length < 5) return -1;
            
            // 1. Try matching the first 40 alphanumeric characters.
            let m = allCharsString.indexOf(quoteChars.substring(0, 40));
            if (m !== -1) return m;
            
            // 2. Fall back to the first 20 characters.
            m = allCharsString.indexOf(quoteChars.substring(0, 20));
            if (m !== -1) return m;

            // 3. Fall back to a 20-character window from the middle of the quote.
            if (quoteChars.length > 20) {
                let midIndex = Math.floor(quoteChars.length / 2) - 10;
                m = allCharsString.indexOf(quoteChars.substring(midIndex, midIndex + 20));
                if (m !== -1) return m;
            }
            
            // 4. Fall back to the final 20 characters.
            if (quoteChars.length > 20) {
                let endIndex = quoteChars.length - 20;
                m = allCharsString.indexOf(quoteChars.substring(endIndex));
                if (m !== -1) return m;
            }

            return -1;
        }
        
        if (!isNoQuote) {
            // If evidence comes from a specific Figure or Table, prioritize locating its caption heading first.
            if (q.sourceElement && q.sourceElement.trim() !== "") {
                let sourceElementStr = q.sourceElement.trim().toLowerCase();
                let variants = [];
                
                // Generate normalized search variants (e.g., "figure1", "fig1" or "table2", "tab2", "tbl2").
                let figMatch = sourceElementStr.match(/\bfig(?:ure)?[\s\.]*([a-z0-9]+)/);
                if (figMatch) {
                    variants.push("figure" + figMatch[1], "fig" + figMatch[1]);
                }
                
                let tabMatch = sourceElementStr.match(/\b(?:table|tab|tbl)[\s\.]*([a-z0-9]+)/);
                if (tabMatch) {
                    variants.push("table" + tabMatch[1], "tab" + tabMatch[1], "tbl" + tabMatch[1]);
                }
                
                for (let variant of variants) {
                    let searchStartIndex = 0;
                    while (true) {
                        let mIndex = allCharsString.indexOf(variant, searchStartIndex);
                        if (mIndex === -1) break;
                        
                        let mappedObj = charToItemMap[mIndex];
                        let gIndex = mappedObj.globalIndex;
                        
                        // Inspect surrounding raw text tokens to skip parenthetical in-text citations like "(Figure 1)".
                        let contextText = "";
                        for (let k = Math.max(0, gIndex - 4); k <= Math.min(globalItemList.length - 1, gIndex + 4); k++) {
                            contextText += globalItemList[k].rawText;
                        }
                        
                        if (!contextText.includes('(') && !contextText.includes(')')) {
                            matchIndex = mIndex; 
                            break;
                        }
                        searchStartIndex = mIndex + variant.length;
                    }
                    if (matchIndex !== -1) break;
                }

                // Fall back to searching the quote text itself, then the raw sourceElement string.
                if (matchIndex === -1) {
                    matchIndex = performTextSearch(q.quote);
                }              
                if (matchIndex === -1 && q.sourceElement && q.sourceElement.trim() !== "") {
                    matchIndex = performTextSearch(q.sourceElement);
                }
            } else {
                matchIndex = performTextSearch(q.quote);
            }
        }

        let targetPage = 1;
        let targetX = 0;
        let targetY = 0;
        let isMargin = false;

        if (matchIndex !== -1 && !isNoQuote) {
            // Exact or partial text match found: place marker directly above the matched text item.
            let targetItemObj = charToItemMap[matchIndex];
            let targetItem = targetItemObj.item;
            targetPage = targetItem.page;
            
            targetX = targetItem.x;
            targetY = targetItem.y - 4;
            
            // Horizontal collision detection: shift marker right in 32px increments if overlapping an existing badge.
            let layer = document.getElementById(`marker-layer-page-${targetPage}`);
            if (layer) {
                let existingMarkers = layer.querySelectorAll('button[class*="marker-domain-"]');
                let offset = 0;
                let isOverlapping = true;
                while (isOverlapping) {
                    isOverlapping = false;
                    let testX = targetX + (offset * 32); 
                    for (let i = 0; i < existingMarkers.length; i++) {
                        let exMarker = existingMarkers[i];
                        let exX = parseFloat(exMarker.style.left);
                        let exY = parseFloat(exMarker.style.top);
                        if (!isNaN(exX) && !isNaN(exY) && Math.abs(exY - targetY) < 15 && Math.abs(exX - testX) < 28) {
                            isOverlapping = true;
                            offset++;
                            break;
                        }
                    }
                }
                targetX = targetX + (offset * 32);
            }
            
            lastFoundPage = targetPage;
        } else {
            // Quote not found in text: place a grey fallback badge in the left page margin.
            isMargin = true;
            targetPage = lastFoundPage || 1;
            
            targetX = 10;
            targetY = 50;
            
            // Vertical collision detection: stack margin markers downward in 32px increments.
            let layer = document.getElementById(`marker-layer-page-${targetPage}`);
            if (layer) {
                let existingMarkers = layer.querySelectorAll('button[class*="marker-domain-"]');
                let offset = 0;
                let isOverlapping = true;
                while (isOverlapping) {
                    isOverlapping = false;
                    let testY = targetY + (offset * 32); 
                    for (let i = 0; i < existingMarkers.length; i++) {
                        let exMarker = existingMarkers[i];
                        let exX = parseFloat(exMarker.style.left);
                        let exY = parseFloat(exMarker.style.top);
                        if (!isNaN(exX) && !isNaN(exY) && Math.abs(exX - targetX) < 15 && Math.abs(exY - testY) < 28) {
                            isOverlapping = true;
                            offset++;
                            break;
                        }
                    }
                }
                targetY = targetY + (offset * 32);
            }
        }

        let layer = document.getElementById(`marker-layer-page-${targetPage}`);
        if (layer) {
            let btn = document.createElement('button');
            btn.className = `marker-domain-${domainNum} absolute text-white font-bold px-2 py-0.5 rounded-full text-[11px] shadow-lg hover:scale-110 z-50 ring-2 ring-white transform transition-transform cursor-pointer whitespace-nowrap`;
            
            // Extract concise question identifier (e.g., "1.1", "2.3a") for the badge label.
            let shortQuestionMatch = q.question.match(/(\d+\.\d+[a-z]?)/);
            let shortQuestion = shortQuestionMatch ? shortQuestionMatch[1] : q.question.split(' ')[0].substring(0, 5);
            
            // Color-code the badge according to the domain's Risk of Bias score.
            const score = domainScores[domainNum];
            let colorClass = 'bg-red-600/50'; 
            if (score === 0) colorClass = 'bg-emerald-500/50';     
            else if (score === -1) colorClass = 'bg-yellow-400/50'; 
            else if (score === -2) colorClass = 'bg-red-500/50';    

            if (isMargin) {
                btn.classList.add('bg-slate-600/50', 'hover:bg-slate-700', 'translate-x-0', 'translate-y-0');
                btn.title = `Question ${shortQuestion} (Quote not found in text) | Click to view reasoning`;
            } else {
                btn.classList.add(colorClass, 'hover:bg-red-700', '-translate-x-1/2', '-translate-y-full');
                btn.title = `Question ${shortQuestion} | Click to view reasoning`;
            }

            btn.style.left = `${targetX}px`;
            btn.style.top = `${targetY}px`;
            btn.innerText = shortQuestion;
            
            // Store metadata attributes on the button so interactive HTML exports can reconstruct click popups.
            btn.setAttribute('data-domain', q.domain);
            btn.setAttribute('data-question-short', shortQuestion);
            let fullQuestionText = q.question;
            if (signalingQuestionsMap[q.domain] && signalingQuestionsMap[q.domain][shortQuestion]) {
                fullQuestionText = signalingQuestionsMap[q.domain][shortQuestion];
            }
            btn.setAttribute('data-question-full', escapeHTML(fullQuestionText || ''));
            btn.setAttribute('data-answer', escapeHTML(q.answer || ''));
            btn.setAttribute('data-quote', escapeHTML(q.quote || 'N/A'));
            btn.setAttribute('data-source', escapeHTML(q.sourceElement || ''));
            btn.classList.add('rob-marker-btn');
            
            // Clicking the marker opens the detail modal displaying the full signaling question, answer, and quote.
            btn.onclick = (e) => {
                e.preventDefault();
                
                let fullQuestionText = q.question; 
                if (signalingQuestionsMap[q.domain] && signalingQuestionsMap[q.domain][shortQuestion]) {
                    fullQuestionText = signalingQuestionsMap[q.domain][shortQuestion];
                }
                
                const titleEl = document.getElementById('message-box-title');
                titleEl.textContent = `Domain ${q.domain} (Q ${shortQuestion})`;
                
                titleEl.removeAttribute('title');
                titleEl.classList.remove('cursor-help');
                Array.from(titleEl.classList).forEach(cls => {
                    if (cls.startsWith('hover:')) titleEl.classList.remove(cls);
                });
                
                const questionEl = document.getElementById('message-box-question');
                if(fullQuestionText) {
                    questionEl.textContent = fullQuestionText;
                    questionEl.style.display = 'block';
                } else {
                    questionEl.style.display = 'none';
                }

                const answerEl = document.getElementById('message-box-answer');
                if(q.answer) {
                    answerEl.textContent = `Answer: ${q.answer}`;
                    answerEl.style.display = 'block';
                } else {
                    answerEl.style.display = 'none';
                }
                
                let sourceElementTag = "";
                if (q.sourceElement && q.sourceElement.trim() !== "") {
                    sourceElementTag = `<span class="text-indigo-600 font-bold mb-2 block"></span>`;
                }

                document.getElementById('message-box-content').innerHTML = `<strong>Quote:</strong><br/>${sourceElementTag}"${q.quote || 'N/A'}"`;
                document.getElementById('message-box').classList.remove('hidden');
                document.addEventListener('keydown', window.handleMsgBoxKeyDown);
            };
            
            layer.appendChild(btn);

            // Smoothly scroll the PDF viewer to the first placed marker of the assessed domain.
            if (index === 0) {
                btn.scrollIntoView({ behavior: 'smooth', block: 'center' });
            }
        }
    });
}

// ============================================================================
// Modal Popups, Textarea Expansion & Batch Assessment Helpers
// ============================================================================

/**
 * Global keyboard handler allowing Enter or Escape to dismiss the marker detail modal.
 */
window.handleMsgBoxKeyDown = function(e) {
    if (e.key === 'Enter' || e.key === 'Escape') {
        e.preventDefault();
        window.closeMessageBox();
    }
};

/**
 * Hides the marker detail modal and detaches its keyboard listener.
 */
window.closeMessageBox = function() {
    document.getElementById('message-box').classList.add('hidden');
    document.removeEventListener('keydown', window.handleMsgBoxKeyDown);
}

/**
 * Toggles a floating, enlarged overlay view for a domain textarea (typically triggered on right-click or double-click)
 * while inserting a layout placeholder to prevent surrounding UI elements from shifting.
 */
function toggleTextareaSize(e, textarea) {
    e.preventDefault(); 
    
    if (textarea.dataset.expanded === "true") {
        // Restore original inline layout and remove placeholder element.
        textarea.dataset.expanded = "false";
        textarea.style.position = '';
        textarea.style.width = '';
        textarea.style.height = '';
        textarea.style.zIndex = '';
        textarea.style.top = '';
        textarea.style.left = '';
        textarea.style.boxShadow = '';
        
        const dummy = textarea.nextElementSibling;
        if (dummy && dummy.classList.contains('textarea-placeholder')) {
            dummy.remove();
        }
    } else {
        // Expand textarea to 1.5x width and 2.0x height as a fixed floating overlay.
        const rect = textarea.getBoundingClientRect();
        textarea.dataset.expanded = "true";
        
        const dummy = document.createElement('div');
        dummy.className = 'textarea-placeholder';
        dummy.style.width = `${rect.width}px`;
        dummy.style.height = `${rect.height}px`;
        textarea.parentNode.insertBefore(dummy, textarea.nextSibling);
        
        const newWidth = rect.width * 1.5;
        const newHeight = rect.height * 2.0;
        
        // Center vertically around original position and clamp within viewport bounds.
        let newTop = rect.top - (newHeight - rect.height) / 2;
        let newLeft = rect.right - newWidth;
        
        if (newTop < 10) newTop = 10;
        if (newTop + newHeight > window.innerHeight - 10) newTop = window.innerHeight - newHeight - 10;
        
        textarea.style.position = 'fixed';
        textarea.style.width = `${newWidth}px`;
        textarea.style.height = `${newHeight}px`;
        textarea.style.top = `${newTop}px`;
        textarea.style.left = `${newLeft}px`;
        textarea.style.zIndex = '1000';
        textarea.style.boxShadow = '0 25px 50px -12px rgba(0, 0, 0, 0.5)';
    }
}

/**
 * Displays a Promise-based confirmation dialog displaying the selected Target Outcome
 * before running a full batch assessment across all 5 domains + summary.
 */
function confirmAssessAll(outcomeName) {
    return new Promise((resolve) => {
        const overlay = document.createElement('div');
        overlay.className = 'fixed inset-0 bg-slate-900 bg-opacity-60 flex justify-center items-center z-50 transition-opacity';
        
        const modal = document.createElement('div');
        modal.className = 'bg-white rounded-xl shadow-2xl p-6 max-w-sm w-full mx-4 border border-slate-200';
        
        modal.innerHTML = `
            <div class="flex items-start mb-4">
                <div class="bg-purple-100 p-2 rounded-full mr-3 shrink-0">
                    <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#9333ea" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="5 3 19 12 5 21 5 3"/></svg>
                </div>
                <div class="w-full">
                    <h3 class="text-lg font-bold text-slate-800">Assess All Domains</h3>
                    <p class="text-sm text-slate-600 mt-1">Execute assessment for all domains?</p>
                    
                    <div class="mt-4 bg-indigo-50 border border-indigo-100 rounded p-2 text-sm shadow-sm">
                        <span class="block text-xs font-bold text-indigo-500 mb-0.5">Target Outcome (Effect of Interest):</span>
                        <span class="font-medium text-slate-800 leading-tight block break-words">${escapeHTML(outcomeName)}</span>
                    </div>
                </div>
            </div>
            <div class="flex justify-end gap-3 pt-4 border-t border-slate-100 mt-3">
                <button id="btn-assess-cancel" class="bg-slate-200 hover:bg-slate-300 text-slate-800 px-4 py-2 rounded shadow-sm transition-colors text-sm font-medium">Cancel</button>
                <button id="btn-assess-do" class="bg-purple-600 hover:bg-purple-700 text-white px-6 py-2 rounded shadow transition-colors text-sm font-medium">Do</button>
            </div>
        `;
        
        overlay.appendChild(modal);
        document.body.appendChild(overlay);
        
        const btnCancel = document.getElementById('btn-assess-cancel');
        const btnDo = document.getElementById('btn-assess-do');
        
        const cleanupAndResolve = (result) => {
            document.removeEventListener('keydown', handleKeyDown);
            if (document.body.contains(overlay)) {
                document.body.removeChild(overlay);
            }
            resolve(result);
        };

        const handleKeyDown = (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                cleanupAndResolve(true);
            } else if (e.key === 'Escape') {
                e.preventDefault();
                cleanupAndResolve(false);
            }
        };

        btnCancel.onclick = () => cleanupAndResolve(false);
        btnDo.onclick = () => cleanupAndResolve(true);
        document.addEventListener('keydown', handleKeyDown);
        btnDo.focus();
    });
}

/**
 * Renders a floating bottom-right progress toast UI for tracking batch assessment progress.
 */
function createProgressUI() {
    const existing = document.getElementById('assess-all-progress');
    if (existing) existing.remove();

    const container = document.createElement('div');
    container.id = 'assess-all-progress';
    container.className = 'fixed bottom-6 right-6 bg-white border border-slate-200 shadow-2xl rounded-xl p-5 w-80 z-50 transform transition-all duration-300 translate-y-0 opacity-100';
    
    container.innerHTML = `
        <div class="flex justify-between items-center mb-2">
            <span class="text-sm font-bold text-slate-800 flex items-center gap-2" id="progress-title">
                <svg class="animate-spin h-4 w-4 text-purple-600" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path></svg>
                Batch Assessment
            </span>
            <span id="progress-text-percent" class="text-xs font-bold text-purple-600">0%</span>
        </div>
        <div class="text-xs font-medium text-slate-500 mb-3" id="progress-text-domain">Initializing...</div>
        <div class="w-full bg-slate-100 rounded-full h-2 mb-1 overflow-hidden shadow-inner">
            <div id="progress-bar-fill" class="bg-purple-600 h-2 rounded-full transition-all duration-500 ease-out" style="width: 0%"></div>
        </div>
    `;
    document.body.appendChild(container);
}

/**
 * Updates the batch progress bar percentage and active domain label.
 */
function updateProgressUI(currentIndex, total, domainName) {
    const percentage = Math.round((currentIndex / total) * 100);
    document.getElementById('progress-bar-fill').style.width = `${percentage}%`;
    document.getElementById('progress-text-percent').innerText = `${percentage}%`;
    document.getElementById('progress-text-domain').innerText = `Assessing: ${domainName}... (${currentIndex + 1}/${total})`;
}

/**
 * Transitions the batch progress toast to a green "Completed" state and fades it out after 3 seconds.
 */
function completeProgressUI() {
    const barFill = document.getElementById('progress-bar-fill');
    const percentText = document.getElementById('progress-text-percent');
    
    barFill.style.width = `100%`;
    barFill.classList.replace('bg-purple-600', 'bg-emerald-500');
    
    percentText.innerText = `100%`;
    percentText.classList.replace('text-purple-600', 'text-emerald-600');
    
    document.getElementById('progress-text-domain').innerText = `All assessments completed!`;
    document.getElementById('progress-text-domain').classList.replace('text-slate-500', 'text-emerald-700');
    
    const titleObj = document.getElementById('progress-title');
    titleObj.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="text-emerald-500"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><path d="m9 11 3 3L22 4"/></svg> Completed`;
    
    setTimeout(() => {
        const container = document.getElementById('assess-all-progress');
        if(container) {
            container.classList.add('opacity-0', 'translate-y-4');
            setTimeout(() => container.remove(), 300);
        }
    }, 3000);
}

/**
 * Sequentially executes Domain 1–5 assessments followed by the Overall Summary assessment,
 * tracks total elapsed time, and notifies any parent iframe hub upon completion.
 */
async function assessAllDomains(skipConfirm = false) {
    if (!apiKey) {
        alert("Gemini API Key is not set. Please set it in Settings.");
        return;
    }
    if (!isGuidanceLoaded) {
        alert("Please load the Cochrane RoB 2.0 Guidance PDF first (Step 1).");
        return;
    }
    if (!isStudyLoaded) {
        alert("Please open the Target Study PDF first (Step 2).");
        return;
    }

    const selectedOutcomeRadio = document.querySelector('input[name="target-outcome"]:checked');
    if (!selectedOutcomeRadio) {
        alert("Target Outcome is not selected.\nPlease select an outcome from the left panel.");
        return;
    }
    const outcomeName = selectedOutcomeRadio.value;

    if (!skipConfirm) {
        const isConfirmed = await confirmAssessAll(outcomeName);
        if (!isConfirmed) return;
    }

    // Record start timestamp to calculate total processing duration.
    const startTime = Date.now();

    // Clear all previous results and markers before starting fresh batch assessment.
    for (let d = 1; d <= 5; d++) {
        document.querySelectorAll(`.marker-domain-${d}`).forEach(el => el.remove());
        updateCircleColor(d, "");
        const ta = document.getElementById(`res-domain-${d}`);
        if(ta) ta.value = "";
    }
    updateCircleColor('summary', "");
    const sumTa = document.getElementById('res-summary');
    if(sumTa) sumTa.value = "";

    const btnAll = document.getElementById('btn-assess-all');
    if (!btnAll) return;

    const originalText = btnAll.innerHTML;
    btnAll.disabled = true;
    btnAll.innerHTML = `<svg class="animate-spin h-3.5 w-3.5 mr-1" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path></svg> Processing...`;

    const targets = [
        { el: document.getElementById('btn-domain-1'), name: 'Domain 1' },
        { el: document.getElementById('btn-domain-2'), name: 'Domain 2' },
        { el: document.getElementById('btn-domain-3'), name: 'Domain 3' },
        { el: document.getElementById('btn-domain-4'), name: 'Domain 4' },
        { el: document.getElementById('btn-domain-5'), name: 'Domain 5' },
        { el: document.getElementById('btn-domain-summary'), name: 'Overall Summary' }
    ];

    createProgressUI();

    for (let i = 0; i < targets.length; i++) {
        const target = targets[i];
        if (!target.el) continue;

        updateProgressUI(i, targets.length, target.name);

        // Trigger the domain assessment button click programmatically.
        target.el.click();

        await new Promise(resolve => setTimeout(resolve, 300));

        // Poll every 500ms until the domain button becomes re-enabled (up to 180s timeout).
        let waitCount = 0;
        while (target.el.disabled && waitCount < 360) {
            await new Promise(resolve => setTimeout(resolve, 500));
            waitCount++;
        }
        if (target.el.disabled) {
            target.el.disabled = false;
            console.warn(`Timeout triggered for ${target.name}`);
        }
        
        // Wait 2 seconds between consecutive domain requests to respect API rate limits.
        if (i < targets.length - 1) {
            await new Promise(resolve => setTimeout(resolve, 2000));
        }
    }

    // Calculate total elapsed minutes and seconds and append to the summary output.
    const elapsedMs = Date.now() - startTime;
    const totalSeconds = Math.floor(elapsedMs / 1000);
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    const formattedMin = String(minutes).padStart(2, '0');
    const formattedSec = String(seconds).padStart(2, '0');

    const finalSumTa = document.getElementById('res-summary');
    if (finalSumTa && finalSumTa.value.trim() !== "") {
        finalSumTa.value = `${finalSumTa.value.trim()}\n\nTime lapsed: ${formattedMin} min ${formattedSec} sec.`;
    }

    completeProgressUI();

    btnAll.disabled = false;
    btnAll.innerHTML = originalText;
	
    // Notify parent window if running inside a batch-processing iframe hub.
	if (window.parent !== window) {
        window.parent.postMessage({ type: 'ASSESS_COMPLETE' }, '*');
    }
}

// ============================================================================
// Outcome & PIC Extraction Functions
// ============================================================================

/**
 * Extracts all primary and secondary clinical endpoints from the target study PDF,
 * ensures at least one outcome is marked as 'primary', and renders radio buttons for selection.
 */
async function extractOutcomesFromStudy(signal) {
    if (!apiKey) return;
    
    document.getElementById('outcome-selector-container').classList.remove('hidden');
    document.getElementById('outcome-radio-list').innerHTML = '<span class="text-slate-500 text-xs animate-pulse">Extracting outcomes...</span>';

    const schema = {
        type: "OBJECT",
        properties: {
            outcomes: {
                type: "ARRAY",
                description: "List of primary and secondary outcomes measured in the study in English.",
                items: {
                    type: "OBJECT",
                    properties: {
                        name: { type: "STRING", description: "Name of the outcome (e.g., Overall Survival, Quality of Life score, 6MWD)" },
                        type: { type: "STRING", description: "'primary' for primary/main outcome, 'secondary' for secondary outcome, or 'unspecified'" }
                    },
                    required: ["name", "type"]
                }
            }
        },
        required: ["outcomes"]
    };

    const payload = {
        contents: [{ role: "user", parts: [
            { text: "Extract all clinical outcomes (endpoints) measured to evaluate treatment effects from the attached clinical trial PDF.\nCategorize each outcome as 'primary' or 'secondary' in the specified JSON schema.\n\n[IMPORTANT] Even if the phrase 'primary outcome' is not explicitly mentioned, classify the main objective endpoint stated in the Abstract/Objectives or the variable used in sample size calculation as 'primary'. Output all outcome names in English exactly or closely matching the study text." },
            { inlineData: { mimeType: "application/pdf", data: studyPdfBase64 } }
        ] }],
        generationConfig: {
            responseMimeType: "application/json",
            responseSchema: schema
        }
    };

    const url = `https://generativelanguage.googleapis.com/v1beta/models/${selectedExtractionModel}:generateContent?key=${apiKey}`;

    try {
        const data = await fetchGeminiWithRetry(url, payload, 5, signal);
        
        const textResult = data.candidates?.[0]?.content?.parts?.[0]?.text;
        if (!textResult) throw new Error("Empty response");
        
        let parsedJSON = parseSafeJSON(textResult);
        
        let outcomes = [];
        if (Array.isArray(parsedJSON)) {
            outcomes = parsedJSON;
        } else if (parsedJSON && Array.isArray(parsedJSON.outcomes)) {
            outcomes = parsedJSON.outcomes;
        }

        // Promote the first extracted outcome to 'primary' if none was explicitly classified as primary.
        const hasPrimary = outcomes.some(o => (typeof o === 'object' && o.type === 'primary'));
        if (!hasPrimary && outcomes.length > 0) {
            if (typeof outcomes[0] === 'object') {
                outcomes[0].type = 'primary';
            }
        }
        renderOutcomeRadios(outcomes);

        // Broadcast extracted outcomes to parent window if embedded in a multi-study hub.
        if (window.parent !== window) {
            window.parent.postMessage({ type: 'OUTCOMES_EXTRACTED', outcomes: outcomes }, '*');
        }

    } catch (e) {
        console.error("Failed to extract outcomes", e);
        document.getElementById('outcome-radio-list').innerHTML = '<span class="text-red-500 text-xs font-bold">Extraction failed after retries. Please reload.</span>';
        throw e; 
    }
}

/**
 * Extracts Population (P), Intervention (I), and Comparator (C) summaries from the study PDF
 * and alerts the user if a multi-arm trial (>=3 arms) is detected so they can restrict the comparison.
 */
async function extractPICFromStudy(signal) {
    if (!apiKey) return;
    
    const picTextarea = document.getElementById('pic-textarea');
    picTextarea.value = "Extracting PIC information (please wait)...";

    const schema = {
        type: "OBJECT",
        properties: {
            P: { type: "STRING", description: "Target Population/Patients (condition, severity, setting, age) concisely in English." },
            I: { type: "STRING", description: "Experimental Intervention(s). If multi-arm (>=3 groups), list all experimental arms here." },
            C: { type: "STRING", description: "Comparator/Control (placebo, standard of care, active comparator) in English." },
            isMultiArm: { type: "BOOLEAN", description: "true if trial has >=3 treatment arms, false for 2-arm trial." }
        },
        required: ["P", "I", "C", "isMultiArm"]
    };

    const payload = {
        contents: [{ role: "user", parts: [
            { text: "Extract Population (P), Intervention (I), and Comparator (C) information from the attached clinical trial PDF.\nSummarize each component concisely in clear English.\n\n[INSTRUCTIONS]\n1. If this is a multi-arm trial (>=3 comparison arms), list all active intervention arms under 'I' and set isMultiArm to true.\n2. Keep each entry succinct, using bullet points or concise phrases." },
            { inlineData: { mimeType: "application/pdf", data: studyPdfBase64 } }
        ] }],
        generationConfig: {
            responseMimeType: "application/json",
            responseSchema: schema
        }
    };

    const url = `https://generativelanguage.googleapis.com/v1beta/models/${selectedExtractionModel}:generateContent?key=${apiKey}`;

    try {
        const data = await fetchGeminiWithRetry(url, payload, 5, signal);
        
        const textResult = data.candidates?.[0]?.content?.parts?.[0]?.text;
        if (!textResult) throw new Error("Empty response");
        
        const result = parseSafeJSON(textResult);
        
        picTextarea.value = `P: ${result.P}\nI: ${result.I}\nC: ${result.C}`;

        // Prompt user to narrow down multi-arm trials to a single pairwise comparison before running RoB 2.0.
        if (result.isMultiArm === true) {
            setTimeout(() => {
                alert("This study appears to be a multi-arm trial (3 or more groups).\nPlease edit the PIC text area to specify EXACTLY ONE intervention (I) and ONE comparator (C) corresponding to your CDSR comparison before running assessment.");
            }, 100);
        }

    } catch (e) {
        console.error("Failed to extract PIC", e);
        picTextarea.value = "P: (Extraction failed after retries)\nI: \nC: \n\nPlease check your API limit or try again later.";
        throw e; 
    }
}

/**
 * Displays a confirmation modal warning that switching the Target Outcome will erase existing
 * PDF markers and domain judgements.
 */
function confirmOutcomeChange(newOutcomeName, radioElement) {
    return new Promise((resolve) => {
        const overlay = document.createElement('div');
        overlay.className = 'fixed inset-0 bg-slate-900 bg-opacity-60 flex justify-center items-center z-50 transition-opacity';
        
        const modal = document.createElement('div');
        modal.className = 'bg-white rounded-xl shadow-2xl p-6 max-w-sm w-full mx-4 border border-slate-200';
        
        modal.innerHTML = `
            <div class="flex items-start mb-4">
                <div class="bg-amber-100 p-2 rounded-full mr-3 shrink-0">
                    <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#d97706" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m15.5 7.5 2.3 2.3a1 1 0 0 0 1.4 0l2.1-2.1a1 1 0 0 0 0-1.4L19 4"/><path d="m21 2-9.6 9.6"/><circle cx="7.5" cy="15.5" r="5.5"/></svg>
                </div>
                <div>
                    <h3 class="text-lg font-bold text-slate-800">Change Target Outcome?</h3>
                    <p class="text-xs text-slate-600 mt-2 leading-relaxed">
                        Do you want to change the target outcome to <span class="font-bold text-slate-900">"${escapeHTML(newOutcomeName)}"</span>?<br>
                        <span class="text-red-600 font-semibold">The previous markings and judgements will be erased.</span>
                    </p>
                </div>
            </div>
            <div class="flex justify-end gap-3 pt-4 border-t border-slate-100 mt-3">
                <button id="btn-outcome-cancel" class="bg-slate-200 hover:bg-slate-300 text-slate-800 px-4 py-2 rounded shadow-sm transition-colors text-sm font-medium">Cancel</button>
                <button id="btn-outcome-change" class="bg-amber-600 hover:bg-amber-700 text-white px-6 py-2 rounded shadow transition-colors text-sm font-medium">Change</button>
            </div>
        `;
        
        overlay.appendChild(modal);
        document.body.appendChild(overlay);
        
        const btnCancel = document.getElementById('btn-outcome-cancel');
        const btnDo = document.getElementById('btn-outcome-change');
        
        const cleanupAndResolve = (result) => {
            document.removeEventListener('keydown', handleKeyDown);
            if (document.body.contains(overlay)) {
                document.body.removeChild(overlay);
            }
            resolve(result);
        };

        const handleKeyDown = (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                cleanupAndResolve(true);
            } else if (e.key === 'Escape') {
                e.preventDefault();
                cleanupAndResolve(false);
            }
        };

        btnCancel.onclick = () => cleanupAndResolve(false);
        btnDo.onclick = () => cleanupAndResolve(true);
        document.addEventListener('keydown', handleKeyDown);
        btnDo.focus();
    });
}

/**
 * Renders radio button controls for each extracted outcome with visual 'pri'/'sec' badges,
 * intercepting clicks to confirm clearing prior assessments when switching outcomes.
 */
function renderOutcomeRadios(outcomes) {
    const listContainer = document.getElementById('outcome-radio-list');
    listContainer.innerHTML = ''; 

    if (!outcomes || outcomes.length === 0) {
        listContainer.innerHTML = '<span class="text-slate-500 text-xs">No outcomes found.</span>';
        return;
    }

    let currentlySelectedValue = outcomes[0]?.name || outcomes[0];

    outcomes.forEach((outcome, index) => {
        let outcomeName = typeof outcome === 'string' ? outcome : outcome.name;
        let outcomeType = typeof outcome === 'string' ? 'unspecified' : outcome.type;

        const label = document.createElement('label');
        label.className = "flex items-start gap-2 cursor-pointer hover:bg-slate-50 p-1 rounded transition-colors";
        
        const radio = document.createElement('input');
        radio.type = "radio";
        radio.name = "target-outcome";
        radio.value = outcomeName;
        radio.className = "mt-0.5 text-blue-600 focus:ring-blue-500";
        if (index === 0) radio.checked = true;

        radio.onclick = async (e) => {
            if (radio.value === currentlySelectedValue) return;

            e.preventDefault();

            const isConfirmed = await confirmOutcomeChange(outcomeName);
            if (isConfirmed) {
                radio.checked = true;
                currentlySelectedValue = radio.value;
                // Wipe existing domain judgements and PDF markers upon outcome switch.
                for (let d = 1; d <= 5; d++) {
                    document.querySelectorAll(`.marker-domain-${d}`).forEach(el => el.remove());
                    updateCircleColor(d, "");
                    const ta = document.getElementById(`res-domain-${d}`);
                    if(ta) ta.value = "";
                }
                updateCircleColor('summary', "");
                const sumTa = document.getElementById('res-summary');
                if(sumTa) sumTa.value = "";
            } else {
                // Restore previous radio button selection if user cancelled.
                const oldRadio = Array.from(document.querySelectorAll('input[name="target-outcome"]'))
                    .find(r => r.value === currentlySelectedValue);
                if (oldRadio) oldRadio.checked = true;
            }
        };

        const span = document.createElement('span');
        span.className = "text-xs leading-tight";

        if (outcomeType === 'primary') {
            span.classList.add("font-bold", "text-slate-900");
            span.innerHTML = `${escapeHTML(outcomeName)} <span class="text-[10px] bg-amber-100 text-amber-800 px-1 py-0.5 rounded ml-1 font-normal border border-amber-200">pri</span>`;
        } else if (outcomeType === 'secondary') {
            span.classList.add("font-medium", "text-slate-600");
            span.innerHTML = `${escapeHTML(outcomeName)} <span class="text-[10px] bg-slate-100 text-slate-500 px-1 py-0.5 rounded ml-1 font-normal border border-slate-200">sec</span>`;
        } else {
            span.classList.add("font-medium", "text-slate-700");
            span.textContent = outcomeName;
        }

        label.appendChild(radio);
        label.appendChild(span);
        listContainer.appendChild(label);
	});
}

/**
 * Constructs a dynamic context header injected before every domain prompt,
 * specifying the active PIC criteria, Target Outcome, Effect of Interest, and Protocol verification rules.
 */
function getDynamicContextPrefix() {
    let prefix = "";

    const picTextarea = document.getElementById('pic-textarea');
    if (picTextarea && picTextarea.value && !picTextarea.value.includes("Extracting")) {
        prefix += `[IMPORTANT EVALUATION CONTEXT]\nThe trial must be assessed strictly according to the following PIC specification. Even if the study is a multi-arm trial with other treatment arms, ignore unlisted arms and restrict your evaluation strictly to the comparison between Intervention (I) and Comparator (C) specified below:\n${picTextarea.value}\n\n`;
    }

    const selectedOutcomeRadio = document.querySelector('input[name="target-outcome"]:checked');
    if (selectedOutcomeRadio) {
        prefix += `[TARGET OUTCOME]\nThe target outcome for this evaluation is: "${selectedOutcomeRadio.value}". Assess risk of bias specifically for this endpoint.\n\n`;
    }

    const effect = document.querySelector('input[name="effect-of-interest"]:checked');
    if (effect) {
        const effectName = effect.value === 'itt' 
            ? "the effect of assignment to intervention (intention-to-treat / ITT)" 
            : "the effect of adhering to intervention (per-protocol)";
        prefix += `[EFFECT OF INTEREST]\nThe purpose is to evaluate ${effectName}.\n\n`;
    }

    if (typeof isProtocolLoaded !== 'undefined' && isProtocolLoaded) {
        prefix += `[PROTOCOL / REGISTRY VERIFICATION]\nA study protocol/registry document is provided as Attachment 3. In assessing reporting bias (Domain 5), cross-check the published findings against this pre-specified protocol.\n\n`;
    }

    return prefix;
}

// ============================================================================
// Interactive HTML Report Export & Parent Hub Integration API
// ============================================================================

/**
 * Exports a self-contained, interactive HTML snapshot of the completed assessment
 * (with API keys stripped for security) and injects a lightweight script so marker popups work offline.
 */
function exportFullReportHTML() {
    if (!isStudyLoaded) {
        alert("Please load a Target Study PDF and run an assessment first.");
        return;
    }

    // Temporarily scrub sensitive API key from DOM inputs/meta tags prior to serializing HTML.
    const originalApiKey = apiKey;
    const originalInputValue = document.getElementById('api-key-input').value;
    const metaKeyEl = document.getElementById('meta-api-key');
    
    document.getElementById('api-key-input').value = "";
    if (metaKeyEl) metaKeyEl.setAttribute('content', '');

    // Commit current textarea and radio/checkbox states into HTML attributes/text nodes.
    const textareas = document.querySelectorAll('textarea');
    textareas.forEach(ta => { 
        ta.textContent = ta.value; 
    });

    const inputs = document.querySelectorAll('input[type="radio"], input[type="checkbox"]');
    inputs.forEach(input => {
        if (input.checked) {
            input.setAttribute('checked', 'checked');
        } else {
            input.removeAttribute('checked');
        }
    });

    // Self-contained event-binding script appended to the exported HTML so marker buttons remain clickable.
    const restoreScript = `
        <script id="restore-script">
            document.addEventListener('DOMContentLoaded', () => {
                document.querySelectorAll('.rob-marker-btn').forEach(btn => {
                    btn.onclick = (e) => {
                        e.preventDefault();
                        const domain = btn.getAttribute('data-domain');
                        const shortQ = btn.getAttribute('data-question-short');
                        const fullQ = btn.getAttribute('data-question-full');
                        const answer = btn.getAttribute('data-answer');
                        const quote = btn.getAttribute('data-quote');
                        const source = btn.getAttribute('data-source');

                        const titleEl = document.getElementById('message-box-title');
                        titleEl.textContent = 'Domain ' + domain + ' (Q ' + shortQ + ')';
                        
                        const questionEl = document.getElementById('message-box-question');
                        if(fullQ) {
                            questionEl.textContent = fullQ;
                            questionEl.style.display = 'block';
                        } else {
                            questionEl.style.display = 'none';
                        }

                        const answerEl = document.getElementById('message-box-answer');
                        if(answer) {
                            answerEl.textContent = 'Answer: ' + answer;
                            answerEl.style.display = 'block';
                        } else {
                            answerEl.style.display = 'none';
                        }
                        
                        let sourceElementTag = "";
                        if (source && source.trim() !== "") {
                            sourceElementTag = '<span class="text-indigo-600 font-bold mb-2 block"></span>';
                        }

                        document.getElementById('message-box-content').innerHTML = '<strong>Quote:</strong><br/>' + sourceElementTag + '"' + quote + '"';
                        document.getElementById('message-box').classList.remove('hidden');
                        
                        const handleKeyDown = function(ev) {
                            if (ev.key === 'Enter' || ev.key === 'Escape') {
                                ev.preventDefault();
                                document.getElementById('message-box').classList.add('hidden');
                                document.removeEventListener('keydown', handleKeyDown);
                            }
                        };
                        document.addEventListener('keydown', handleKeyDown);
                    };
                });
            });
        <\/script>
    `;

    const tempDiv = document.createElement('div');
    tempDiv.innerHTML = restoreScript;
    document.body.appendChild(tempDiv);

    const htmlContent = "<!DOCTYPE html>\n" + document.documentElement.outerHTML;
    
    // Clean up injected script and restore original API key in the live session.
    document.body.removeChild(tempDiv);

    document.getElementById('api-key-input').value = originalInputValue;
    if (metaKeyEl) metaKeyEl.setAttribute('content', originalApiKey);

    const authorYear = document.getElementById('study-author-year').textContent.trim();
    const safeName = authorYear.replace(/[^a-zA-Z0-9]/g, '_') || 'Study';
    const filename = `RoB2_InteractiveReport_${safeName}.html`;

    const blob = new Blob([htmlContent], { type: "text/html;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
}

/**
 * Public API exposed on `window` allowing a parent batch-orchestrator iframe hub to inject
 * a Base64-encoded study PDF, render it, and trigger metadata extraction automatically.
 */
window.loadPdfFromHub = async function(base64Data, filename) {
    studyPdfBase64 = base64Data;
    isStudyLoaded = true;
    
    const statusEl = document.getElementById('target-study-status');
    statusEl.textContent = 'Loaded via Batch';
    statusEl.className = 'text-xs px-2 py-1 bg-emerald-100 text-emerald-800 rounded font-bold';
    
    // Reset existing domain markers and judgements.
    for (let d = 1; d <= 5; d++) {
        document.querySelectorAll(`.marker-domain-${d}`).forEach(el => el.remove());
        updateCircleColor(d, "");
        const ta = document.getElementById(`res-domain-${d}`);
        if(ta) ta.value = "";
    }
    updateCircleColor('summary', "");
    const sumTa = document.getElementById('res-summary');
    if(sumTa) sumTa.value = "";

    // Decode Base64 string into a binary Uint8Array and construct a File object for PDF.js rendering.
    const byteString = atob(base64Data);
    const ab = new ArrayBuffer(byteString.length);
    const ia = new Uint8Array(ab);
    for (let i = 0; i < byteString.length; i++) {
        ia[i] = byteString.charCodeAt(i);
    }
    const file = new File([ab], filename, { type: 'application/pdf' });
    
    await renderPDFToCanvas(file);

    extractStudyInfo();
    extractPICFromStudy();
    extractOutcomesFromStudy();
};

/**
 * Public API exposed on `window` allowing a parent batch-orchestrator hub to programmatically
 * select a target outcome radio button and launch a full unattended batch assessment.
 */
window.startAssessmentFromHub = async function(outcomeName) {
    const radios = document.querySelectorAll('input[name="target-outcome"]');
    for (const radio of radios) {
        if (radio.value === outcomeName) {
            radio.checked = true;
            if (typeof currentlySelectedValue !== 'undefined') {
                currentlySelectedValue = outcomeName;
            }
            break;
        }
    }
    await assessAllDomains(true); 
};
