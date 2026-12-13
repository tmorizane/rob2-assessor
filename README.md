# rob2-assessor
Automatic assessor of risk of bias of parallel randomized controlled trials according to Cochrane RoB 2 tool

This tool is an application that leverages Google's generative AI "Gemini" to powerfully support the assessment of Cochrane Risk of Bias 2.0 (RoB 2.0) in clinical research papers (parallel randomized controlled trials).

## Gemini API Keys
This tool acts as a "bridge" connecting the user interface running on your computer with Google's AI servers (Gemini). The pass required for this integration is the "API Key".

## Preparation for Evaluation (Loading Files)
Guidance: Loads the official guidance document (PDF) for Cochrane RoB 2.0 Parallel RCTs (https://www.riskofbias.info/welcome/rob-2-0-tool/current-version-of-rob-2). This loads the signaling questions required for assessing each domain into the tool. Hovering your mouse over a Domain will display a list.
Target Study: Loads the PDF of the paper to be evaluated.
Once loaded, the AI automatically analyzes the paper and extracts "Author and Year of Publication", "PIC Information (Population, Intervention, Comparison)", and "List of Target Outcomes for Evaluation" into the left panel.
Protocol (Opt.): (Optional feature) Load the PDF of the study protocol or clinical trial registration information if available. Adding this enables comparison between pre-planned analyses and reported results, particularly improving assessment accuracy for Domain 5, though RoB evaluation can still be executed without setting this.

## Configuring Evaluation Conditions
After loading the paper, please wait until the list of outcomes and PIC information are displayed. Check and set the evaluation prerequisites in the left panel. Loading the study protocol PDF will finish quickly.

## Executing Risk of Bias Assessment
Clicking the purple Assess All Domains button at the top of the right panel will sequentially execute fully automated evaluations from Domain 1 to 5 up to the Overall Summary. The progress of the batch evaluation can be checked in real time via the progress bar at the bottom right of the screen.

## Reviewing Results and Exporting
Evaluation results can be checked and edited on screen, and can also be saved as reports.

Export Doc: Downloads a Word-compatible .doc file containing evaluation results for all domains, PIC information, and an overall summary (with a traffic-light icon table).

## Data Privacy and Copyright Compliance 
When evaluating subscription-based or paywalled full-text articles, users should configure their Google Gemini API account under a paid billing tier rather than the free tier to ensure that transmitted manuscript contents are not logged or utilized for subsequent model training. Furthermore, if full-text PDFs are accessed through an institutional library subscription, reviewers must verify and adhere to the terms of the licensing agreement between their institution and the publisher regarding text and data mining or automated analysis. To respect copyright restrictions on paywalled articles, only the synthesized assessment summary generated via the "Export Doc" function should be shared or distributed within the review team, whereas full-text markup exports (e.g., annotated page images or interactive HTML snapshots containing verbatim excerpts) must not be redistributed. By contrast, when assessing open-access articles available as free full text under permissive licenses (e.g., Creative Commons), these copyright and redistribution restrictions do not apply. 
